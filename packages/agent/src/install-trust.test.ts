import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installDirectoryProblems, type InstallTrustDeps } from './install-trust.js';

type Entry = { uid?: number; gid?: number; mode?: number; link?: string; file?: boolean };
/** A fake host: path -> owner, mode and optional link target. Root owns what is not said otherwise. */
function host(entries: Record<string, Entry>, uid = 0): InstallTrustDeps {
  return {
    uid,
    lstat: path => {
      const entry = entries[path];
      if (!entry) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return { uid: entry.uid ?? 0, gid: entry.gid ?? 0, mode: entry.mode ?? (entry.file ? 0o600 : 0o755),
        isSymbolicLink: () => entry.link !== undefined, isDirectory: () => !entry.file && entry.link === undefined };
    },
    realpath: path => entries[path]?.link ?? path,
  };
}
const DIR = '/opt/magnus-agent';
/** What `npm install --prefix` and `install-service` leave when root runs them. */
const standard = (): Record<string, Entry> => ({
  '/': {}, '/opt': {}, [DIR]: {},
  [`${DIR}/.env`]: { file: true, mode: 0o600 },
  [`${DIR}/launcher`]: {}, [`${DIR}/launcher/launcher.mjs`]: { file: true, mode: 0o644 },
  [`${DIR}/versions`]: {}, [`${DIR}/versions/4.4.1`]: { mode: 0o700 }, [`${DIR}/versions/4.4.1/node_modules`]: {},
  [`${DIR}/current`]: { link: `${DIR}/versions/4.4.1` }, [`${DIR}/last-good`]: { link: `${DIR}/versions/4.4.1` },
  [`${DIR}/node_modules`]: { link: `${DIR}/versions/4.4.1/node_modules` },
});

describe('a privileged agent\'s install directory', () => {
  it('accepts a standard install, the layout without a launcher, and a directory that does not exist yet', () => {
    expect(installDirectoryProblems(DIR, host(standard()))).toEqual([]);
    expect(installDirectoryProblems(DIR, host({ '/': {}, '/opt': {}, [DIR]: {}, [`${DIR}/.env`]: { file: true }, [`${DIR}/node_modules`]: {} }))).toEqual([]);
    expect(installDirectoryProblems(DIR, host({ '/': {}, '/opt': {} }))).toEqual([]);
  });

  it('accepts group write for the root group, and a sticky directory above it', () => {
    const entries = { ...standard(), [`${DIR}/versions`]: { mode: 0o775, gid: 0 }, '/opt': { mode: 0o1777 } };
    expect(installDirectoryProblems(DIR, host(entries))).toEqual([]);
  });

  it('says nothing to an agent that is not root', () => {
    expect(installDirectoryProblems(DIR, host({ ...standard(), [DIR]: { uid: 1000 } }, 1000))).toEqual([]);
  });

  it('names a directory another account owns, and the command that fixes it', () => {
    const problems = installDirectoryProblems(DIR, host({ ...standard(), [DIR]: { uid: 1000 } }));
    expect(problems[0]).toMatch(/^\/opt\/magnus-agent belongs to uid 1000: a privileged agent runs as root from \/opt\/magnus-agent/);
    expect(problems.at(-1)).toBe("Fix: sudo chown -h root:root '/opt/magnus-agent' && sudo chmod go-w '/opt/magnus-agent' (links keep their mode), or run the agent unprivileged (magnus-agent install-service --unprivileged)");
  });

  it.each([
    ['the environment file', `${DIR}/.env`, { file: true, uid: 1000 }, /\.env belongs to uid 1000/],
    ['the launcher directory', `${DIR}/launcher`, { uid: 1000 }, /launcher belongs to uid 1000/],
    ['the launcher', `${DIR}/launcher/launcher.mjs`, { file: true, mode: 0o666 }, /launcher\.mjs is writable by every account/],
    ['the versions directory', `${DIR}/versions`, { mode: 0o775, gid: 1000 }, /versions is writable by group 1000/],
    ['the running version', `${DIR}/versions/4.4.1`, { uid: 1000 }, /versions\/4\.4\.1 belongs to uid 1000/],
    ['the current link', `${DIR}/current`, { uid: 1000, link: `${DIR}/versions/4.4.1` }, /current belongs to uid 1000/],
    ['a directory above it', '/opt', { uid: 1000 }, /^\/opt belongs to uid 1000, which can replace everything below it/],
    ['a parent open to every account', '/opt', { mode: 0o777 }, /^\/opt is writable by every account/],
  ] as Array<[string, string, Entry, RegExp]>)('refuses when another account controls %s', (_label, path, entry, expected) => {
    const problems = installDirectoryProblems(DIR, host({ ...standard(), [path]: entry }));
    expect(problems.some(problem => expected.test(problem))).toBe(true);
    expect(problems.at(-1)).toContain(`'${path}'`);
  });

  it('follows the current link out of the directory and judges what it names', () => {
    const entries = { ...standard(), '/srv': {}, '/srv/releases': { uid: 1000 }, '/srv/releases/4.4.1': { uid: 1000 }, [`${DIR}/current`]: { link: '/srv/releases/4.4.1' } };
    const problems = installDirectoryProblems(DIR, host(entries));
    expect(problems.some(problem => problem.startsWith('/srv/releases belongs to uid 1000'))).toBe(true);
    expect(problems.some(problem => problem.startsWith('/srv/releases/4.4.1 belongs to uid 1000'))).toBe(true);
  });
});

describe('start-up and `magnus-agent check`', () => {
  const base = { NODE_ENV: 'production', CONTROL_API_URL: 'https://magnus.example.com:4000',
    TLS_CERT_PATH: '/opt/magnus-agent/certs/agent.crt', TLS_KEY_PATH: '/opt/magnus-agent/certs/agent.key' };
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'magnus-install-trust-'));
    await writeFile(join(dir, '.env'), '', { mode: 0o600 });
    for (const [key, value] of Object.entries(base)) vi.stubEnv(key, value);
    vi.stubEnv('AGENT_INSTALL_DIR', dir);
  });
  afterEach(async () => { vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.resetModules(); await rm(dir, { recursive: true, force: true }); });

  // The test account owns the temporary directory: to a root agent that is another account's directory.
  it.skipIf(process.getuid?.() === 0)('a root agent reports an install directory another account owns as a configuration error', async () => {
    vi.spyOn(process, 'geteuid').mockReturnValue(0);
    const errors = (await import('./env.js')).configurationErrors();
    expect(errors.some(error => error.startsWith(`${dir} belongs to uid ${process.getuid?.()}`))).toBe(true);
    expect(errors.some(error => error.startsWith('Fix: sudo chown -h root:root'))).toBe(true);
  });

  it('an unprivileged agent is not held to it', async () => {
    vi.stubEnv('MAGNUS_AGENT_PRIVILEGED', 'false');
    expect((await import('./env.js')).configurationErrors()).toEqual([]);
  });
});
