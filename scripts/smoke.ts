/**
 * A check against the real Antigravity CLI: starts the compiled plugin the way Archon does
 * and runs a few very small turns on the cheapest model. It needs agy installed and signed
 * in, and each turn uses a little of the signed-in account's quota.
 *
 *   bun scripts/smoke.ts              information calls and three small turns
 *   bun scripts/smoke.ts --no-turns   information calls only: no model is called
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import type { ProviderChunk } from '@archon/provider-contract';
import { connectProvider } from '@archon/provider-contract/plugin';
import { assetName, compile, hostTarget } from './build';

const MODEL = 'gemini-4-hydrogen';
const EFFORT = 'low' as const;
const withTurns = !process.argv.includes('--no-turns');

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
}

const executable = join(import.meta.dir, '..', 'dist', assetName(hostTarget()));
if (!existsSync(executable)) await compile(hostTarget());

const cwd = mkdtempSync(join(tmpdir(), 'archon-agy-smoke-'));
const child = spawn(executable, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
const exited = new Promise<number | null>(resolve => child.once('close', resolve));
const host = await connectProvider({
  readable: Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
  writable: Writable.toWeb(child.stdin),
});

async function turn(
  prompt: string,
  resume: string | undefined,
  options: Parameters<typeof host.sendQuery>[3]
): Promise<{ chunks: ProviderChunk[]; result: Extract<ProviderChunk, { type: 'result' }> | undefined }> {
  const chunks: ProviderChunk[] = [];
  for await (const chunk of host.sendQuery(prompt, cwd, resume, options)) chunks.push(chunk);
  for (const chunk of chunks) {
    if (chunk.type === 'warning') console.log(`     warning ${chunk.code}: ${chunk.message}`);
  }
  const result = chunks.find(
    (chunk): chunk is Extract<ProviderChunk, { type: 'result' }> => chunk.type === 'result'
  );
  if (result?.failure) {
    console.log(`     failure ${result.failure.class}: ${JSON.stringify(result.failure)}`);
  }
  return { chunks, result };
}

try {
  check('handshake', host.descriptor.id === 'agy', `protocol ${String(host.descriptor.protocol)}`);
  const signal = new AbortController().signal;

  const credential = await host.checkCredential({ signal, env: {} });
  check('checkCredential', credential.state === 'usable', credential.state);

  // Statuses only: the quota check's text holds the account's usage figures.
  const { checks } = await host.diagnose({ signal });
  check(
    'diagnose',
    checks.every(entry => entry.status !== 'fail'),
    checks.map(entry => `${entry.id}=${entry.status}`).join(' ')
  );

  const catalog = await host.listModels({ scope: 'install', env: {}, signal });
  const models = catalog.state === 'models' ? catalog.models : [];
  check(
    'listModels',
    models.some(model => model.id === MODEL),
    catalog.state === 'models' ? `${String(models.length)} models` : catalog.state
  );

  if (withTurns) {
    const base = { model: MODEL, nodeConfig: { effort: EFFORT } };

    const first = await turn('Reply with the single word ok and nothing else.', undefined, base);
    const sessionId = first.result?.sessionId;
    check(
      'turn',
      first.result !== undefined && !first.result.failure && /ok/i.test(first.result.text ?? ''),
      `${first.chunks.map(chunk => chunk.type).join(' ')} | tokens ${JSON.stringify(first.result?.tokens)}`
    );

    const second = await turn(
      'Which single word did you just reply with? Answer with that word only.',
      sessionId,
      base
    );
    check(
      'resumed turn',
      second.result?.resumed === true && /ok/i.test(second.result.text ?? ''),
      `resumed=${String(second.result?.resumed)} | tokens ${JSON.stringify(second.result?.tokens)}`
    );

    // Passes --json-schema and --settings as file paths.
    const third = await turn('What is the capital of France?', undefined, {
      ...base,
      outputFormat: {
        type: 'json_schema',
        schema: {
          type: 'object',
          properties: { capital: { type: 'string' } },
          required: ['capital'],
        },
      },
      assistantConfig: {
        permissionMode: 'default',
        settings: { permissions: { allow: ['command(git status)'] } },
      },
    });
    const structured = third.result?.structuredOutput as { capital?: unknown } | undefined;
    check(
      'structured turn',
      typeof structured?.capital === 'string' && /paris/i.test(structured.capital),
      JSON.stringify(third.result?.structuredOutput)
    );
  }
} finally {
  await host.close();
  const code = await Promise.race([
    exited,
    new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), 10_000)),
  ]);
  if (code === 'timeout') child.kill();
  check('plugin exits when the connection closes', code === 0, String(code));
  rmSync(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}
process.exit(failures === 0 ? 0 : 1);
