/**
 * Compiles the plugin into the release assets Archon downloads:
 * `dist/archon-provider-agy-<os>-<arch>[.exe]` and `dist/checksums.txt`.
 *
 *   bun scripts/build.ts                       every target
 *   bun scripts/build.ts --host                the platform this runs on
 *   bun scripts/build.ts --target linux-x64    one target; the flag may repeat
 *   bun scripts/build.ts --checksums-only      rewrite checksums.txt for what dist/ holds
 *
 * A release builds the macOS targets on a macOS runner and the others on Linux, then
 * writes the checksums once over all of them (see .github/workflows/release.yml).
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import manifest from '../archon-plugin.json';

const ROOT = join(import.meta.dir, '..');
const DIST = join(ROOT, 'dist');
const EXECUTABLE: string = manifest.executable;

export const TARGETS = [
  'linux-x64',
  'linux-arm64',
  'darwin-x64',
  'darwin-arm64',
  'windows-x64',
  'windows-arm64',
] as const;
export type Target = (typeof TARGETS)[number];

/** The release asset name Archon asks for on a platform. */
export function assetName(target: Target): string {
  return `${EXECUTABLE}-${target}${target.startsWith('windows-') ? '.exe' : ''}`;
}

export function hostTarget(): Target {
  const os = process.platform === 'win32' ? 'windows' : process.platform;
  const target = `${os}-${process.arch}`;
  if (!(TARGETS as readonly string[]).includes(target)) {
    throw new Error(`No release target for this platform: ${target}`);
  }
  return target as Target;
}

/** Compiles one target and returns the path of its executable. */
export async function compile(target: Target, outDir: string = DIST): Promise<string> {
  mkdirSync(outDir, { recursive: true });
  const outfile = join(outDir, assetName(target));
  const build = Bun.spawn(
    [
      process.execPath,
      'build',
      '--compile',
      // The executable must not read .env or bunfig.toml from the folder it starts in.
      '--no-compile-autoload-dotenv',
      '--no-compile-autoload-bunfig',
      `--target=bun-${target}`,
      join(ROOT, 'src', 'main.ts'),
      '--outfile',
      outfile,
    ],
    { cwd: ROOT, stdout: 'inherit', stderr: 'inherit' }
  );
  const code = await build.exited;
  if (code !== 0) throw new Error(`bun build failed for ${target} (exit ${String(code)})`);
  return outfile;
}

/** Writes `checksums.txt` over every asset in the folder, in `sha256sum` format. */
export function writeChecksums(outDir: string = DIST): string[] {
  const assets = readdirSync(outDir)
    .filter(name => name.startsWith(`${EXECUTABLE}-`))
    .sort();
  const lines = assets.map(name => {
    const digest = createHash('sha256').update(readFileSync(join(outDir, name))).digest('hex');
    return `${digest}  ${name}\n`;
  });
  writeFileSync(join(outDir, 'checksums.txt'), lines.join(''));
  return assets;
}

function requestedTargets(argv: readonly string[]): Target[] {
  if (argv.includes('--checksums-only')) return [];
  if (argv.includes('--host')) return [hostTarget()];
  const named = argv.flatMap((arg, index) => (arg === '--target' ? [argv[index + 1] ?? ''] : []));
  for (const name of named) {
    if (!(TARGETS as readonly string[]).includes(name)) {
      throw new Error(`Unknown target "${name}". Targets: ${TARGETS.join(', ')}`);
    }
  }
  return named.length > 0 ? (named as Target[]) : [...TARGETS];
}

if (import.meta.main) {
  for (const target of requestedTargets(process.argv.slice(2))) {
    console.log(`building ${assetName(target)}`);
    await compile(target);
  }
  const assets = writeChecksums();
  console.log(`checksums.txt covers ${String(assets.length)} asset(s): ${assets.join(', ')}`);
}
