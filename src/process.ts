import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

/** How much of a child's stderr is kept, from its end, as failure evidence. */
const STDERR_TAIL_CHARS = 4000;
/** Longest stdout kept from a short command such as `agy models`. */
const EXEC_STDOUT_MAX_CHARS = 4_000_000;
/** How long a child gets to exit after SIGTERM before SIGKILL (POSIX). */
const KILL_GRACE_MS = 3000;

function tail(text: string, addition: string): string {
  const joined = text + addition;
  return joined.length <= STDERR_TAIL_CHARS ? joined : joined.slice(-STDERR_TAIL_CHARS);
}

/**
 * Stops the child and what it started. The child stays in this process's group, because
 * the Archon plugin host cleans that group up when the plugin exits. Windows has no
 * signal a console-less process handles, so its tree is force-killed.
 */
export function killProcessTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    killer.once('error', () => child.kill());
    return;
  }
  child.kill('SIGTERM');
  const force = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }, KILL_GRACE_MS);
  force.unref();
  child.once('close', () => {
    clearTimeout(force);
  });
}

export interface ProcessExit {
  code: number | null;
  signal: string | null;
  /** The end of what the process wrote to stderr. */
  stderr: string;
  /** Set when the process could not be started at all, such as `ENOENT`. */
  spawnError?: NodeJS.ErrnoException;
}

export interface ExecResult extends ProcessExit {
  stdout: string;
  timedOut: boolean;
}

export interface SpawnOptions {
  env: NodeJS.ProcessEnv;
  cwd?: string;
}

/** Runs a short command to its end. Never rejects: a failure is in the result. */
export function execCommand(
  command: readonly string[],
  options: SpawnOptions & { signal?: AbortSignal; timeoutMs: number }
): Promise<ExecResult> {
  return new Promise(resolve => {
    const [file = '', ...args] = command;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let child: ChildProcess;
    const finish = (exit: Omit<ProcessExit, 'stderr'>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolve({ ...exit, stdout, stderr, timedOut });
    };
    const onAbort = (): void => {
      killProcessTree(child);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
    }, options.timeoutMs);
    try {
      child = spawn(file, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      finish({ code: null, signal: null, spawnError: error as NodeJS.ErrnoException });
      return;
    }
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      if (stdout.length < EXEC_STDOUT_MAX_CHARS) stdout += chunk;
    });
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = tail(stderr, chunk);
    });
    child.once('error', error => {
      finish({ code: null, signal: null, spawnError: error as NodeJS.ErrnoException });
    });
    child.once('close', (code, signal) => {
      finish({ code, signal });
    });
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface StreamingProcess {
  /** Complete stdout lines, in order. Ends when the process has exited or failed to start. */
  lines: AsyncIterable<string>;
  /** Resolves once the process is gone. Never rejects. */
  exit: Promise<ProcessExit>;
  kill(): void;
}

/** Starts a process, writes `stdin` to it, closes its input and streams its stdout lines. */
export function spawnStreaming(
  command: readonly string[],
  options: SpawnOptions & { stdin: string }
): StreamingProcess {
  const [file = '', ...args] = command;
  const queue: string[] = [];
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let stderr = '';
  let ended = false;
  let wake: (() => void) | undefined;
  let resolveExit: (exit: ProcessExit) => void = () => undefined;
  const exit = new Promise<ProcessExit>(resolve => {
    resolveExit = resolve;
  });
  const end = (result: Omit<ProcessExit, 'stderr'>): void => {
    if (ended) return;
    buffer += decoder.end();
    if (buffer.trim() !== '') queue.push(buffer);
    buffer = '';
    ended = true;
    wake?.();
    resolveExit({ ...result, stderr });
  };

  let child: ChildProcess | undefined;
  try {
    child = spawn(file, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (error) {
    end({ code: null, signal: null, spawnError: error as NodeJS.ErrnoException });
  }
  if (child) {
    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.trim() !== '') queue.push(line);
        newline = buffer.indexOf('\n');
      }
      wake?.();
    });
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = tail(stderr, chunk);
    });
    child.once('error', error => {
      end({ code: null, signal: null, spawnError: error as NodeJS.ErrnoException });
    });
    child.once('close', (code, signal) => {
      end({ code, signal });
    });
    // A process that exits before reading its input closes the pipe; the exit reports why.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(options.stdin);
  }

  async function* lines(): AsyncGenerator<string> {
    for (;;) {
      while (queue.length > 0) {
        const line = queue.shift();
        if (line !== undefined) yield line;
      }
      if (ended) return;
      await new Promise<void>(resolve => {
        wake = resolve;
      });
      wake = undefined;
    }
  }

  return {
    lines: lines(),
    exit,
    kill: (): void => {
      if (child) killProcessTree(child);
    },
  };
}
