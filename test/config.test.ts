import { describe, expect, test } from 'bun:test';
import { configSchemas, DEFAULT_PERMISSION_MODE, parseAgyConfig } from '../src/config';
import { redactEnvSecrets } from '../src/failure';

describe('parseAgyConfig', () => {
  test('keeps a valid config and trims its strings', () => {
    const raw = {
      model: '  gemini-4-neon ',
      effort: 'high',
      permissionMode: 'plan',
      agyBinaryPath: '/opt/agy/bin/agy',
      additionalDirectories: ['/srv/a', '/srv/b'],
      sandbox: true,
      agent: 'reviewer',
      settings: { permissions: { allow: ['command(git status)'] } },
      disableSlashCommands: true,
    };
    const parsed: { config: object; dropped: string[] } = parseAgyConfig(raw);
    expect(parsed).toEqual({ config: { ...raw, model: 'gemini-4-neon' }, dropped: [] });
    // The caller's object is left as it was.
    expect(raw.model).toBe('  gemini-4-neon ');
  });

  test('nothing configured is an empty config', () => {
    expect(parseAgyConfig(undefined)).toEqual({ config: {}, dropped: [] });
    expect(DEFAULT_PERMISSION_MODE).toBe('bypass');
  });

  test('drops each value the schema rejects and keeps the rest', () => {
    const { config, dropped } = parseAgyConfig({
      model: 'gemini-4-neon',
      effort: 'ultra',
      permissionMode: 'yolo',
      sandbox: 'yes',
      unknownKey: 1,
      additionalDirectories: ['/srv/a', 7, '   ', '/srv/b'],
    });
    expect(config).toEqual({ model: 'gemini-4-neon', additionalDirectories: ['/srv/a', '/srv/b'] });
    expect([...dropped].sort()).toEqual([
      'additionalDirectories.1',
      'additionalDirectories.2',
      'effort',
      'permissionMode',
      'sandbox',
      'unknownKey',
    ]);
  });

  test('reports paths only, never the rejected values', () => {
    const { dropped } = parseAgyConfig({ agent: { token: 'sk-do-not-print' } });
    expect(dropped).toEqual(['agent']);
    expect(JSON.stringify(dropped)).not.toContain('sk-do-not-print');
  });
});

describe('snapshot schema', () => {
  test('keeps what a resumed run needs and strips what belongs to one machine', () => {
    const parsed = configSchemas.snapshot.parse({
      model: 'gemini-4-neon',
      effort: 'high',
      permissionMode: 'auto',
      agyBinaryPath: '/opt/agy/bin/agy',
      additionalDirectories: ['/srv/a'],
      sandbox: true,
      agent: 'reviewer',
      settings: { permissions: { allow: [] } },
      disableSlashCommands: true,
    });
    expect(parsed).toEqual({ model: 'gemini-4-neon', effort: 'high', permissionMode: 'auto' });
  });
});

describe('redactEnvSecrets', () => {
  test('blanks the values of secret-looking environment variables, and no others', () => {
    const env = {
      GEMINI_API_KEY: 'AIza-secret-value',
      GITHUB_TOKEN: 'ghp_secret_value',
      HOME: '/home/someone',
      EMPTY_SECRET: '',
    };
    const redacted = redactEnvSecrets(
      'failed with AIza-secret-value and ghp_secret_value in /home/someone',
      env
    );
    expect(redacted).not.toContain('AIza-secret-value');
    expect(redacted).not.toContain('ghp_secret_value');
    expect(redacted).toContain('/home/someone');
  });
});
