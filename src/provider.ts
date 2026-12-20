import {
  buildProviderSubprocessEnv,
  type CredentialStatus,
  type IAgentProvider,
  type ProviderCapabilities,
  type ProviderChunk,
  type ProviderDiagnostics,
  type ProviderModel,
  type ProviderModelCatalog,
  type SendQueryOptions,
} from '@archon/provider-contract';
import type { ProviderLog, ProviderLogSink } from '@archon/provider-contract/plugin';
import { parseAgyEvent, userMessageLine } from './agy-events';
import { buildEffectivePrompt, buildTurnArgs, prepareTurnFiles, requestOutputSchema } from './args';
import { resolveAgyBinary, type ResolvedBinary } from './binary';
import { AGY_CAPABILITIES } from './capabilities';
import { DEFAULT_PERMISSION_MODE, parseAgyConfig, type AgyPermissionMode } from './config';
import {
  ClassifiedProviderError,
  failureResult,
  redactEnvSecrets,
  type ResultChunk,
} from './failure';
import {
  catalogHasModel,
  modelFamilyLabel,
  parseModelCatalog,
  selectModel,
  type ModelCatalog,
} from './models';
import { execCommand, spawnStreaming, type ProcessExit } from './process';
import { exhaustedQuota, quotaSummary, readAccountUsage } from './quota';
import { deniedActionsWarning, successResult, TurnMapper } from './stream';

export const AGY_PROVIDER_ID = 'agy';

/** How long a quiet turn goes between heartbeats, and how long agy gets to exit after its result. */
const HEARTBEAT_MS = 15_000;
/** Longest wait for `agy models`, `agy usage` and `agy --version`. */
const SHORT_COMMAND_TIMEOUT_MS = 20_000;
/** How long a cancelled turn waits for agy to be gone before it stops waiting. */
const CANCEL_EXIT_WAIT_MS = 5000;
/** How long one `agy models` answer is reused within this process. */
const CATALOG_TTL_MS = 5 * 60_000;

export interface AgyProviderOptions {
  /**
   * The command line that starts agy, from its resolved path. Tests run a script that
   * stands in for agy through this.
   */
  command?: (binaryPath: string) => string[];
  /** Receives log records. They never carry prompt text, replies or agy's output. */
  log?: ProviderLogSink;
  heartbeatMs?: number;
  catalogTtlMs?: number;
}

interface Launch {
  command: string[];
  binary: ResolvedBinary;
  env: NodeJS.ProcessEnv;
}

interface Timer<T> {
  promise: Promise<T>;
  cancel(): void;
}

function timer<T>(ms: number, value: T): Timer<T> {
  let handle: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<T>(resolve => {
    handle = setTimeout(() => {
      resolve(value);
    }, ms);
    // Never the reason the plugin process stays alive.
    handle.unref();
  });
  return {
    promise,
    cancel: (): void => {
      clearTimeout(handle);
    },
  };
}

const catalogCache = new Map<string, { at: number; catalog: ModelCatalog }>();

function describeExit(exit: ProcessExit): string {
  if (exit.spawnError) return `agy could not be started (${exit.spawnError.code ?? 'error'})`;
  if (exit.signal) return `agy was stopped by signal ${exit.signal}`;
  return `agy exited with code ${String(exit.code)}`;
}

/**
 * Runs Archon turns through the official Antigravity CLI. Each turn is one `agy` process
 * in stream-JSON mode: agy signs in with its own login, runs its own tool loop and applies
 * its own permissions. The provider starts the binary, writes the prompt to its stdin and
 * translates what it prints; it never reads agy's credential files.
 */
export class AgyProvider implements IAgentProvider {
  private readonly command: (binaryPath: string) => string[];
  private readonly log: ProviderLogSink | undefined;
  private readonly heartbeatMs: number;
  private readonly catalogTtlMs: number;

  constructor(options: AgyProviderOptions = {}) {
    this.command = options.command ?? ((binaryPath): string[] => [binaryPath]);
    this.log = options.log;
    this.heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
    this.catalogTtlMs = options.catalogTtlMs ?? CATALOG_TTL_MS;
  }

  getType(): string {
    return AGY_PROVIDER_ID;
  }

  getCapabilities(): ProviderCapabilities {
    return AGY_CAPABILITIES;
  }

  async *sendQuery(
    prompt: string,
    cwd: string,
    resumeSessionId?: string,
    options: SendQueryOptions = {}
  ): AsyncGenerator<ProviderChunk> {
    const signal = options.abortSignal;
    if (signal?.aborted) return;
    let result: ResultChunk | undefined;
    try {
      result = yield* this.runTurn(prompt, cwd, resumeSessionId, options);
    } catch (error) {
      result =
        error instanceof ClassifiedProviderError
          ? failureResult(error.failureClass, error.errorSubtype, error.message)
          : failureResult(
              'unknown',
              'agy_provider_error',
              error instanceof Error ? error.message : String(error)
            );
    }
    // A cancelled turn ends without a result and never settles.
    if (signal?.aborted || result === undefined) return;
    this.note(result.failure ? 'warn' : 'info', 'agy.turn_finished', {
      failed: result.failure !== undefined,
      ...(result.failure ? { failureClass: result.failure.class } : {}),
    });
    yield result;
    yield { type: 'settled' };
  }

  /** Streams one turn's events and returns its result, or `undefined` when it was cancelled. */
  private async *runTurn(
    prompt: string,
    cwd: string,
    resumeSessionId: string | undefined,
    options: SendQueryOptions
  ): AsyncGenerator<ProviderChunk, ResultChunk | undefined> {
    const signal = options.abortSignal;
    if (options.execContext?.kind === 'container') {
      // The engine checks `containerExec` first; a turn must never fall back to the host.
      throw new ClassifiedProviderError(
        'misconfigured',
        'agy_container_unsupported',
        'The agy provider runs the Antigravity CLI on the Archon host and cannot run a turn inside a container.'
      );
    }
    const env = buildProviderSubprocessEnv(options);
    const { config, dropped } = parseAgyConfig(options.assistantConfig);
    if (dropped.length > 0) {
      yield {
        type: 'warning',
        code: 'agy.config_invalid_fields_dropped',
        message: `Ignored invalid assistants.agy settings: ${dropped.join(', ')}.`,
      };
    }
    const binary = resolveAgyBinary(config.agyBinaryPath, env);
    const launch: Launch = { command: this.command(binary.path), binary, env };

    const requestedModel = options.model ?? config.model;
    const requestedEffort: unknown = options.nodeConfig?.effort ?? config.effort;
    let catalog: ModelCatalog | undefined;
    if (requestedModel !== undefined && requestedEffort !== undefined) {
      // Which efforts a model takes is only in agy's own list.
      catalog = await this.loadCatalog(launch, signal);
      if (signal?.aborted) return undefined;
      if (catalog === undefined) {
        yield {
          type: 'warning',
          code: 'agy.model_catalog_unavailable',
          message:
            'Could not read the model list from "agy models", so the requested effort was passed to agy unchecked.',
        };
      }
    }
    const selection = selectModel(requestedModel, requestedEffort, catalog);
    for (const warning of selection.warnings) yield { type: 'warning', ...warning };

    const titleRequest = options.purpose === 'title-generation';
    // A title needs no tools: agy's own settings decide, and nothing is approved for it.
    const permissionMode: AgyPermissionMode = titleRequest
      ? 'default'
      : (config.permissionMode ?? DEFAULT_PERMISSION_MODE);
    const outputSchema = requestOutputSchema(options);
    const files = await prepareTurnFiles({ outputSchema, settings: config.settings });
    const mapper = new TurnMapper();
    let kill: (() => void) | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const args = buildTurnArgs({
        model: selection.model,
        effort: selection.effort,
        resumeSessionId,
        permissionMode,
        config: titleRequest ? { ...config, disableSlashCommands: true } : config,
        files,
      });
      this.note('info', 'agy.turn_started', {
        resumed: resumeSessionId !== undefined,
        modelSet: selection.model !== undefined,
        effortSet: selection.effort !== undefined,
        structuredOutput: outputSchema !== undefined,
        permissionMode,
        binarySource: binary.source,
      });
      const child = spawnStreaming([...launch.command, ...args], {
        env,
        cwd,
        stdin: userMessageLine(buildEffectivePrompt(prompt, options)),
      });
      kill = child.kill;
      const aborted = new Promise<'abort'>(resolve => {
        onAbort = (): void => {
          resolve('abort');
        };
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
      });

      let events = 0;
      let lastBeat = Date.now();
      const lines = child.lines[Symbol.asyncIterator]();
      let pending = lines.next();
      for (;;) {
        const tick = timer(this.heartbeatMs, 'tick' as const);
        const next = await Promise.race([pending, tick.promise, aborted]);
        tick.cancel();
        // A cancelled turn, or one that has its result while agy stays up: stop agy and
        // give it a moment to be gone, so nothing of it outlives the turn.
        if (next === 'abort' || (next === 'tick' && mapper.result !== undefined)) {
          child.kill();
          const wait = timer(CANCEL_EXIT_WAIT_MS, undefined);
          await Promise.race([child.exit, wait.promise]);
          wait.cancel();
          break;
        }
        if (next === 'tick') {
          // Silence during a tool call is the tool running. Silence otherwise is left for
          // Archon's idle timeout to judge.
          if (mapper.hasOpenTools) {
            yield { type: 'heartbeat' };
            lastBeat = Date.now();
          }
          continue;
        }
        if (next.done === true) break;
        pending = lines.next();
        const event = parseAgyEvent(next.value);
        if (event === undefined) continue;
        events++;
        const chunks = mapper.push(event);
        if (chunks.length > 0) {
          yield* chunks;
          lastBeat = Date.now();
        } else if (Date.now() - lastBeat >= this.heartbeatMs) {
          // agy is producing output that makes no chunk yet, such as reply text still streaming.
          yield { type: 'heartbeat' };
          lastBeat = Date.now();
        }
      }
      yield* mapper.drain();
      if (signal?.aborted) return undefined;

      const result = mapper.result;
      if (result?.status === 'SUCCESS') {
        const denied = deniedActionsWarning(result);
        if (denied) yield { type: 'warning', ...denied };
        return successResult(mapper, result, {
          resumeSessionId,
          wantsStructuredOutput: outputSchema !== undefined,
        });
      }
      const exit = await Promise.race([
        child.exit,
        // Only reached when agy outlived its result and was just killed.
        timer<ProcessExit>(CANCEL_EXIT_WAIT_MS, { code: null, signal: null, stderr: '' }).promise,
      ]);
      const failed = await this.classifyFailure({
        launch,
        mapper,
        exit,
        events,
        model: selection.model,
        catalog,
        signal,
      });
      if (signal?.aborted) return undefined;
      const sessionId = mapper.result?.conversation_id || mapper.conversationId;
      if (sessionId) failed.sessionId = sessionId;
      const tokens = mapper.turnUsage(resumeSessionId !== undefined);
      if (tokens && tokens.total !== 0) failed.tokens = tokens;
      return failed;
    } catch (error) {
      // Calls already announced are closed before the failure is reported.
      yield* mapper.drain();
      throw error;
    } finally {
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      kill?.();
      await files.cleanup();
    }
  }

  /**
   * Classifies a turn that did not succeed. The class comes only from structured signals:
   * how the process ended, agy's model list and agy's quota report. agy's error text is
   * kept as evidence and never decides the class.
   */
  private async classifyFailure(input: {
    launch: Launch;
    mapper: TurnMapper;
    exit: ProcessExit;
    events: number;
    model: string | undefined;
    catalog: ModelCatalog | undefined;
    signal: AbortSignal | undefined;
  }): Promise<ResultChunk> {
    const { launch, mapper, exit, events, signal } = input;
    const status = mapper.result?.status;
    const evidence = redactEnvSecrets(
      mapper.result?.error?.trim() ||
        [describeExit(exit), exit.stderr.trim()].filter(part => part !== '').join(': '),
      launch.env
    );
    if (exit.spawnError) return failureResult('misconfigured', 'agy_spawn_failed', evidence);
    // agy's flag parser exits with 2 before it writes any event.
    if (events === 0 && exit.code === 2) {
      return failureResult('misconfigured', 'agy_invalid_arguments', evidence);
    }
    if (signal?.aborted) return failureResult('unknown', 'agy_turn_failed', evidence);

    const catalog = input.catalog ?? (await this.loadCatalog(launch, signal));
    // agy checks the model before it starts a conversation, so a turn that never reached
    // `init` with a model agy does not list was refused for the model.
    if (
      input.model !== undefined &&
      !mapper.sawInit &&
      catalog !== undefined &&
      !catalogHasModel(catalog, input.model)
    ) {
      return failureResult('misconfigured', 'agy_model_not_listed', evidence);
    }

    if (!signal?.aborted) {
      const usage = readAccountUsage(
        await execCommand([...launch.command, 'usage', '--json'], {
          env: launch.env,
          signal,
          timeoutMs: SHORT_COMMAND_TIMEOUT_MS,
        })
      );
      if (usage.state === 'ok') {
        const model = input.model ?? mapper.initModel;
        const family =
          catalog !== undefined && model !== undefined
            ? modelFamilyLabel(catalog, model)
            : undefined;
        const exhausted = exhaustedQuota(usage.groups, family);
        if (exhausted) {
          return failureResult(
            'quota_exhausted',
            'agy_quota_exhausted',
            `${evidence} (${exhausted.evidence})`,
            exhausted.resetAt !== undefined ? { resetAt: exhausted.resetAt } : {}
          );
        }
      }
    }
    if (status === undefined) {
      return failureResult('transient', 'stream_ended_without_result', evidence);
    }
    return failureResult('unknown', `agy_result_${status.toLowerCase()}`, evidence);
  }

  private async loadCatalog(
    launch: Launch,
    signal: AbortSignal | undefined
  ): Promise<ModelCatalog | undefined> {
    const key = launch.command.join('\u0000');
    const cached = catalogCache.get(key);
    if (cached && Date.now() - cached.at < this.catalogTtlMs) return cached.catalog;
    const exec = await execCommand([...launch.command, 'models'], {
      env: launch.env,
      signal,
      timeoutMs: SHORT_COMMAND_TIMEOUT_MS,
    });
    if (exec.spawnError || exec.timedOut || exec.code !== 0) return undefined;
    const catalog = parseModelCatalog(exec.stdout);
    if (catalog.models.length === 0) return undefined;
    catalogCache.set(key, { at: Date.now(), catalog });
    return catalog;
  }

  private launchFor(
    assistantConfig: SendQueryOptions['assistantConfig'],
    env: NodeJS.ProcessEnv
  ): { launch: Launch; config: ReturnType<typeof parseAgyConfig>['config'] } {
    const { config } = parseAgyConfig(assistantConfig);
    const binary = resolveAgyBinary(config.agyBinaryPath, env);
    return { launch: { command: this.command(binary.path), binary, env }, config };
  }

  /**
   * Asks agy for the signed-in account's quota, which it can answer only when its own
   * login works. No model request is sent and no credential is read.
   */
  async checkCredential(
    request: Parameters<IAgentProvider['checkCredential']>[0]
  ): Promise<CredentialStatus> {
    if (request.execContext?.kind === 'container') {
      return { state: 'not_checked', source: 'native' };
    }
    const env = { ...process.env, ...request.env };
    let launch: Launch;
    try {
      ({ launch } = this.launchFor(request.assistantConfig, env));
    } catch (error) {
      return {
        state: 'check_failed',
        source: 'native',
        evidence: error instanceof Error ? error.message : 'agy could not be found',
      };
    }
    const usage = readAccountUsage(
      await execCommand([...launch.command, 'usage', '--json'], {
        env,
        signal: request.signal,
        timeoutMs: SHORT_COMMAND_TIMEOUT_MS,
      })
    );
    request.signal.throwIfAborted();
    if (usage.state === 'ok') return { state: 'usable', source: 'native' };
    // An agy without the `usage` command can only be checked by running a turn.
    if (usage.state === 'unsupported') return { state: 'not_checked', source: 'native' };
    return {
      state: 'check_failed',
      source: 'native',
      evidence: redactEnvSecrets(usage.evidence, env),
    };
  }

  async diagnose(
    request: Parameters<NonNullable<IAgentProvider['diagnose']>>[0]
  ): Promise<ProviderDiagnostics> {
    const checks: ProviderDiagnostics['checks'] = [];
    const env = { ...process.env };
    let launch: Launch;
    let config: ReturnType<typeof parseAgyConfig>['config'];
    try {
      ({ launch, config } = this.launchFor(request.assistantConfig, env));
    } catch (error) {
      checks.push({
        id: 'agy-binary',
        label: 'Antigravity CLI',
        status: 'fail',
        message: error instanceof Error ? error.message : 'agy could not be found',
        remedy:
          'Install the Antigravity CLI, or set AGY_BIN_PATH or assistants.agy.agyBinaryPath to the agy executable',
      });
      return { checks };
    }
    const run = (args: string[]): ReturnType<typeof execCommand> =>
      execCommand([...launch.command, ...args], {
        env,
        signal: request.signal,
        timeoutMs: SHORT_COMMAND_TIMEOUT_MS,
      });

    const version = await run(['--version']);
    request.signal.throwIfAborted();
    const versionOk = !version.spawnError && !version.timedOut && version.code === 0;
    checks.push({
      id: 'agy-binary',
      label: 'Antigravity CLI',
      status: versionOk ? 'ok' : 'fail',
      message: versionOk
        ? `${launch.binary.path} (via ${launch.binary.source}, ${version.stdout.trim().split(/\r?\n/)[0] ?? 'version unknown'})`
        : `${launch.binary.path} did not run: ${describeExit(version)}`,
      ...(versionOk ? {} : { remedy: 'Reinstall the Antigravity CLI or fix the configured path' }),
    });
    if (!versionOk) return { checks };

    const usage = readAccountUsage(await run(['usage', '--json']));
    request.signal.throwIfAborted();
    checks.push(
      usage.state === 'ok'
        ? {
            id: 'agy-account',
            label: 'Antigravity sign-in',
            status: 'ok',
            message: `Signed in. ${quotaSummary(usage.groups) || 'No quota reported'}`,
          }
        : usage.state === 'unsupported'
          ? {
              id: 'agy-account',
              label: 'Antigravity sign-in',
              status: 'skip',
              message: 'This agy has no "usage" command, so the sign-in cannot be checked',
              remedy: 'Update the Antigravity CLI to 1.5.22 or later',
            }
          : {
              id: 'agy-account',
              label: 'Antigravity sign-in',
              status: 'fail',
              message: `agy could not report the account: ${redactEnvSecrets(usage.evidence, env)}`,
              remedy: 'Run "agy" in a terminal once and sign in',
            }
    );

    // The model Archon resolved for this provider wins over `assistants.agy.model`.
    const model = request.model ?? config.model;
    const modelSource = request.model !== undefined ? 'The resolved model' : 'assistants.agy.model';
    const catalog = await this.loadCatalog(launch, request.signal);
    request.signal.throwIfAborted();
    if (catalog === undefined) {
      checks.push({
        id: 'agy-models',
        label: 'Antigravity models',
        status: 'warn',
        message: '"agy models" returned no model list',
        remedy: 'Run "agy models" in a terminal to see why',
      });
    } else if (model !== undefined && !catalogHasModel(catalog, model)) {
      checks.push({
        id: 'agy-models',
        label: 'Antigravity models',
        status: 'warn',
        message: `${modelSource} is "${model}", which "agy models" does not list (${String(catalog.models.length)} models listed)`,
        remedy:
          'Use an id from "agy models", or keep it if it is a custom model in agy\'s own settings',
      });
    } else {
      checks.push({
        id: 'agy-models',
        label: 'Antigravity models',
        status: 'ok',
        message: `${String(catalog.models.length)} models listed${model !== undefined ? `; "${model}" is one of them` : ''}`,
      });
    }

    const permissionMode = config.permissionMode ?? DEFAULT_PERMISSION_MODE;
    checks.push({
      id: 'agy-permission-mode',
      label: 'Antigravity permissions',
      status: 'ok',
      message:
        permissionMode === 'bypass'
          ? 'permissionMode is bypass: agy approves every tool call without asking (--dangerously-skip-permissions). Set assistants.agy.permissionMode to auto, accept-edits, plan or default to change it'
          : permissionMode === 'default'
            ? "permissionMode is default: agy follows its own settings and denies any action it would have asked about"
            : `permissionMode is ${permissionMode} (agy --mode ${permissionMode}); agy denies any action it would have asked about`,
    });
    return { checks };
  }

  /**
   * The ids `agy models` lists for agy's own sign-in: first each family's base id with the
   * efforts it takes, then every listed id that is not a family's base. agy signs in only
   * with its own login and Archon delivers it no stored credential, so the `user` scope has
   * no connection.
   */
  async listModels(
    request: Parameters<IAgentProvider['listModels']>[0]
  ): Promise<ProviderModelCatalog> {
    if (request.scope === 'user') return { state: 'not_connected' };
    const env = { ...process.env, ...request.env };
    let launch: Launch;
    try {
      ({ launch } = this.launchFor(request.assistantConfig, env));
    } catch (error) {
      return {
        state: 'failed',
        reason: error instanceof Error ? error.message : 'agy could not be found',
      };
    }
    const catalog = await this.loadCatalog(launch, request.signal);
    request.signal.throwIfAborted();
    if (catalog === undefined) {
      return {
        state: 'failed',
        reason: '"agy models" returned no model list. Run "agy models" in a terminal to see why',
      };
    }
    const models: ProviderModel[] = [];
    for (const [base, efforts] of catalog.efforts) {
      models.push({
        id: base,
        label: modelFamilyLabel(catalog, base) ?? base,
        ...(efforts.length > 0 ? { reasoningLevels: [...efforts] } : {}),
      });
    }
    for (const entry of catalog.models) {
      if (!catalog.efforts.has(entry.id)) models.push({ id: entry.id, label: entry.label ?? entry.id });
    }
    return { state: 'models', models };
  }

  private note(level: ProviderLog['level'], msg: string, bindings: ProviderLog['bindings']): void {
    void this.log?.({ level, msg, bindings }).catch(() => undefined);
  }
}
