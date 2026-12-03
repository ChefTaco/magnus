import { describe, expect, it } from 'vitest';
import {
  CODEX_OWNER_NOT_CONFIGURED,
  codexOwnerName,
  codexUpdateRequestFromEnvironment,
  codexUpdateRequestSchema,
  verifyCodexRelease,
  codexNpmCandidates,
  codexNpmInstallPrefix,
  codexProvenance,
  codexUpdateSupported,
  codexTargetEnvironment,
  codexVersionManagerPaths,
  decodeJwtExpiration,
  isStandaloneCodexInstall,
  isVersionBehind,
  parseCodexVersion,
  parseNpmCodexVersion,
} from './codex-manager.js';

describe('Codex manager helpers', () => {
  it('parses Codex CLI versions', () => {
    expect(parseCodexVersion('codex-cli 0.154.0\n')).toBe('0.154.0');
    expect(parseCodexVersion('0.155.0-beta.1')).toBe('0.155.0-beta.1');
    expect(parseCodexVersion('missing')).toBeNull();
  });

  it('compares numeric version components', () => {
    expect(isVersionBehind('0.153.2', '0.154.0')).toBe(true);
    expect(isVersionBehind('0.154.0', '0.154.0')).toBe(false);
    expect(isVersionBehind('0.155.0', '0.154.0')).toBe(false);
  });

  it('accepts scalar and array npm version responses', () => {
    expect(parseNpmCodexVersion('"0.154.0"')).toBe('0.154.0');
    expect(parseNpmCodexVersion('["0.153.4", "0.154.0"]')).toBe('0.154.0');
    expect(parseNpmCodexVersion('0.154.0\n')).toBe('0.154.0');
  });

  it('recognizes standalone Codex release targets', () => {
    expect(isStandaloneCodexInstall(
      '/home/operator/.codex',
      '/home/operator/.codex/packages/standalone/releases/0.154.0-x86_64-unknown-linux-musl/bin/codex',
    )).toBe(true);
    expect(isStandaloneCodexInstall(
      '/home/operator/.codex',
      '/home/operator/.nvm/versions/node/v24.18.0/bin/codex',
    )).toBe(false);
  });

  it('decodes only the JWT expiration timestamp', () => {
    const payload = Buffer.from(JSON.stringify({ exp: 1_800_000_000, secret: 'ignored' })).toString('base64url');
    expect(decodeJwtExpiration(`header.${payload}.signature`)).toBe('2027-01-15T08:00:00.000Z');
    expect(decodeJwtExpiration('invalid')).toBeNull();
  });

  it('discovers newest version-manager installs first', () => {
    expect(codexVersionManagerPaths('/home/operator/.nvm/versions/node', ['v20.18.0', 'v24.18.0']))
      .toEqual([
        '/home/operator/.nvm/versions/node/v24.18.0/bin/codex',
        '/home/operator/.nvm/versions/node/v20.18.0/bin/codex',
      ]);
  });

  it('updates npm-managed Codex in the prefix that owns its bin directory', () => {
    expect(codexNpmInstallPrefix('/usr/local/bin/codex')).toBe('/usr/local');
    expect(codexNpmInstallPrefix('/home/operator/.npm-global/bin/codex')).toBe('/home/operator/.npm-global');
    expect(codexNpmInstallPrefix('/home/operator/.nvm/versions/node/v24.13.0/bin/codex'))
      .toBe('/home/operator/.nvm/versions/node/v24.13.0');
    expect(codexNpmInstallPrefix('/home/operator/.local/share/pnpm/codex')).toBeNull();
  });

  it('classifies every discovered path and refuses non-owned package trees', () => {
    const home = '/home/operator';
    const codexHome = `${home}/.codex`;
    const cases = [
      ['/usr/bin/codex', '/usr/lib/node_modules/@openai/codex/bin/codex.js', 'npm'],
      ['/usr/local/bin/codex', '/usr/local/lib/node_modules/@openai/codex/bin/codex.js', 'npm'],
      [`${home}/.npm-global/bin/codex`, `${home}/.npm-global/lib/node_modules/@openai/codex/bin/codex.js`, 'npm'],
      [`${home}/.local/bin/codex`, `${codexHome}/packages/standalone/releases/v1/bin/codex`, 'standalone'],
      [`${home}/.local/share/pnpm/codex`, `${home}/.local/share/pnpm/codex`, 'pnpm'],
      [`${home}/.volta/bin/codex`, `${home}/.volta/tools/image/packages/codex/bin/codex`, 'volta'],
      [`${home}/.bun/bin/codex`, `${home}/.bun/install/global/node_modules/@openai/codex/bin/codex.js`, 'bun'],
      [`${home}/.asdf/shims/codex`, `${home}/.asdf/installs/nodejs/v24/bin/codex`, 'asdf'],
      [`${home}/.local/share/mise/shims/codex`, `${home}/.local/share/mise/installs/node/v24/bin/codex`, 'mise'],
      [`${home}/.nix-profile/bin/codex`, '/nix/store/example/bin/codex', 'nix'],
      ['/nix/var/nix/profiles/default/bin/codex', '/nix/store/example/bin/codex', 'nix'],
      ['/snap/bin/codex', '/usr/bin/snap', 'snap'],
      [`${home}/.nvm/versions/node/v24/bin/codex`, `${home}/.nvm/versions/node/v24/lib/node_modules/@openai/codex/bin/codex.js`, 'nvm'],
      [`${home}/.local/share/fnm/node-versions/v24/installation/bin/codex`, `${home}/.local/share/fnm/node-versions/v24/installation/lib/node_modules/@openai/codex/bin/codex.js`, 'fnm'],
      [`${home}/.fnm/node-versions/v24/installation/bin/codex`, `${home}/.fnm/node-versions/v24/installation/lib/node_modules/@openai/codex/bin/codex.js`, 'fnm'],
      [`${home}/.asdf/installs/nodejs/v24/bin/codex`, `${home}/.asdf/installs/nodejs/v24/lib/node_modules/@openai/codex/bin/codex.js`, 'asdf'],
      [`${home}/.local/share/mise/installs/node/v24/bin/codex`, `${home}/.local/share/mise/installs/node/v24/lib/node_modules/@openai/codex/bin/codex.js`, 'mise'],
      ['/usr/bin/codex', '/opt/vendor/codex', 'unknown'],
    ] as const;
    for (const [bin, resolved, expected] of cases) {
      expect(codexProvenance(bin, resolved, codexHome), bin).toBe(expected);
      expect(codexUpdateSupported(expected)).toBe(['standalone', 'npm', 'nvm', 'fnm'].includes(expected));
    }
  });

  it('checks the npm sibling of a user-managed Codex before system npm paths', () => {
    expect(codexNpmCandidates('/home/operator/.nvm/versions/node/v24.13.0/bin/codex'))
      .toEqual([
        '/home/operator/.nvm/versions/node/v24.13.0/bin/npm',
        '/usr/bin/npm',
        '/usr/local/bin/npm',
      ]);
    expect(codexNpmCandidates(null)).toEqual(['/usr/bin/npm', '/usr/local/bin/npm']);
  });

  it('lets Codex create a missing default home on first use', () => {
    expect(codexTargetEnvironment('/home/operator', '/home/operator/.codex'))
      .toEqual({ HOME: '/home/operator' });
  });

  it('preserves an explicitly custom Codex home', () => {
    expect(codexTargetEnvironment('/home/operator', '/var/lib/operator-codex'))
      .toEqual({ HOME: '/home/operator', CODEX_HOME: '/var/lib/operator-codex' });
  });
});

describe('the account whose Codex is managed', () => {
  it('comes from the explicit settings, in order', () => {
    expect(codexOwnerName({ CODEX_USER: 'operator', HERMES_USER: 'deploy' }, 0)).toBe('operator');
    expect(codexOwnerName({ HERMES_USER: 'deploy', HERMES_OWNER: 'operator' }, 0)).toBe('deploy');
    expect(codexOwnerName({ HERMES_OWNER: 'operator' }, 0)).toBe('operator');
    expect(codexOwnerName({ CODEX_USER: 'root' }, 0)).toBe('root');
  });

  it('is never taken from SUDO_USER or USER, and a root agent never defaults to root', () => {
    expect(codexOwnerName({ SUDO_USER: 'deploy', USER: 'deploy' }, 0)).toBeNull();
    expect(codexOwnerName({ USER: 'root' }, 0)).toBeNull();
    expect(codexOwnerName({}, 0)).toBeNull();
    expect(CODEX_OWNER_NOT_CONFIGURED).toContain('CODEX_USER');
  });

  it('is the agent\'s own account when the agent is not root', () => {
    expect(codexOwnerName({ SUDO_USER: 'deploy' }, 1000, () => 'operator')).toBe('operator');
  });

  it('refuses a name that is not an account name', () => {
    expect(codexOwnerName({ CODEX_USER: '../../tmp/rogue' }, 0)).toBeNull();
    expect(codexOwnerName({ CODEX_USER: 'operator; id' }, 0)).toBeNull();
  });
});

describe('a Codex update is pinned and verified before it is installed', () => {
  const integrity = `sha512-${'A'.repeat(86)}==`;
  const other = `sha512-${'B'.repeat(86)}==`;
  const lock = (version: string, value: string) => JSON.stringify({ packages: { 'node_modules/@openai/codex': { version, integrity: value } } });
  /** A stage that records what npm was asked to do and holds whatever lockfile the "registry" produced. */
  function stage(options: { lock: string; audit?: number }) {
    const calls: string[][] = [];
    const files = new Map<string, string>();
    return { calls, files, input: {
      stage: '/tmp/magnus-codex-verify-fixture',
      npm: async (args: string[]) => {
        calls.push(args);
        if (args[0] === 'install') files.set('/tmp/magnus-codex-verify-fixture/package-lock.json', options.lock);
        return { code: args[0] === 'audit' ? options.audit ?? 0 : 0, stdout: '', stderr: args[0] === 'audit' && options.audit ? 'invalid registry signature' : '' };
      },
      write: async (path: string, content: string) => { files.set(path, content); },
      read: async (path: string) => { const content = files.get(path); if (content === undefined) throw new Error('missing'); return content; },
    } };
  }

  it('accepts an exact version with or without its integrity, and nothing else', () => {
    expect(codexUpdateRequestSchema.safeParse({}).success).toBe(true);
    expect(codexUpdateRequestSchema.safeParse({ version: '0.63.0' }).success).toBe(true);
    expect(codexUpdateRequestSchema.safeParse({ version: '0.63.0', integrity }).success).toBe(true);
    for (const bad of [{ version: 'latest' }, { version: '^0.63.0' }, { version: '0.63.0 --global evil' }, { integrity }, { version: '0.63.0', integrity: 'sha1-abc' }, { version: '0.63.0', registry: 'https://example.com' }])
      expect(codexUpdateRequestSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it('reaches the supervised worker by name, with signatures required unless they were switched off', () => {
    expect(codexUpdateRequestFromEnvironment({})).toEqual({ requireSignatures: true });
    expect(codexUpdateRequestFromEnvironment({ CODEX_UPDATE_VERSION: '0.63.0', CODEX_UPDATE_INTEGRITY: integrity, CODEX_UPDATE_REQUIRE_SIGNATURES: 'false' }))
      .toEqual({ version: '0.63.0', integrity, requireSignatures: false });
    expect(() => codexUpdateRequestFromEnvironment({ CODEX_UPDATE_VERSION: 'latest' })).toThrow();
  });

  it('fetches exactly the requested version without running its scripts, then verifies the registry signatures', async () => {
    const fixture = stage({ lock: lock('0.63.0', integrity) });
    await expect(verifyCodexRelease({ version: '0.63.0', integrity, requireSignatures: true, ...fixture.input })).resolves.toEqual({ integrity });
    expect(JSON.parse(fixture.files.get('/tmp/magnus-codex-verify-fixture/package.json')!).dependencies).toEqual({ '@openai/codex': '0.63.0' });
    expect(fixture.calls).toEqual([
      ['install', '--prefix', '/tmp/magnus-codex-verify-fixture', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'],
      ['audit', 'signatures', '--prefix', '/tmp/magnus-codex-verify-fixture', '--omit=dev'],
    ]);
  });

  it('refuses a package whose integrity is not the one the Control API named, before any signature check', async () => {
    const fixture = stage({ lock: lock('0.63.0', other) });
    await expect(verifyCodexRelease({ version: '0.63.0', integrity, requireSignatures: true, ...fixture.input })).rejects.toThrow(/not the requested .*nothing was installed/);
    expect(fixture.calls.map(args => args[0])).toEqual(['install']);
  });

  it('refuses another version, a missing integrity and a failed signature check', async () => {
    await expect(verifyCodexRelease({ version: '0.63.0', requireSignatures: true, ...stage({ lock: lock('0.64.0', integrity) }).input })).rejects.toThrow(/did not record/);
    await expect(verifyCodexRelease({ version: '0.63.0', requireSignatures: true, ...stage({ lock: '{"packages":{"node_modules/@openai/codex":{"version":"0.63.0"}}}' }).input })).rejects.toThrow(/did not record/);
    await expect(verifyCodexRelease({ version: '0.63.0', requireSignatures: true, ...stage({ lock: lock('0.63.0', integrity), audit: 1 }).input }))
      .rejects.toThrow(/signatures .* could not be verified; nothing was installed/);
  });

  it('skips only the signature check when the operator switched it off, and still pins and compares', async () => {
    const fixture = stage({ lock: lock('0.63.0', integrity), audit: 1 });
    await expect(verifyCodexRelease({ version: '0.63.0', integrity, requireSignatures: false, ...fixture.input })).resolves.toEqual({ integrity });
    expect(fixture.calls.map(args => args[0])).toEqual(['install']);
    await expect(verifyCodexRelease({ version: '0.63.0', integrity: other, requireSignatures: false, ...stage({ lock: lock('0.63.0', integrity) }).input })).rejects.toThrow(/not the requested/);
  });
});
