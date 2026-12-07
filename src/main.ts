import { Readable, Writable } from 'node:stream';
import { serveProvider, type PluginIO } from '@archon/provider-contract/plugin';
import { descriptor } from './descriptor';
import { bridgeProtocol } from './protocol-bridge';
import { AgyProvider, type AgyProviderOptions } from './provider';

export { descriptor };

/** Serves the provider over the given streams until the host closes them. */
export function serveAgyProvider(
  io: PluginIO,
  options: Omit<AgyProviderOptions, 'log'> = {}
): Promise<void> {
  return serveProvider(
    { descriptor, create: log => new AgyProvider({ ...options, log }) },
    bridgeProtocol(io)
  );
}

// Standard output carries only protocol messages. Anything this process has to say goes
// to the host as a log record, and agy's own output is read from pipes, never inherited.
if (import.meta.main) {
  await serveAgyProvider({
    readable: Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
    writable: Writable.toWeb(process.stdout),
  });
}
