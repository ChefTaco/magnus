import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, closeSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  holdsInstalledAgent, INSTALL_WALK_LIMIT, inspectInstallDirectory, installDirectoryProblems, installNotes, installOwnershipMode, installProblemLines, installOwnershipRecord, planInstallDirectory, prepareInstallDirectory,
  resetInstallOwnershipState, reportedInstallOwnership, takeInstallOwnership, type InstallDirectoryReport, type InstallOwnershipDeps, type InstallTakeover, type InstallTrustDeps,
} from './install-trust.js';

type Entry = { uid?: number; gid?: number; mode?: number; link?: string; file?: boolean };
/** A fake host: path -> owner, mode and optional link target. Root owns what is not said otherwise. */
function host(entries: Record<string, Entry>, uid = 0): InstallTrustDeps {
  const missing = () => Object.assign(new Error('missing'), { code: 'ENOENT' });
  return {
    uid,
    lstat: path => {
      const entry = entries[path];
      if (!entry) throw missing();
      return { uid: entry.uid ?? 0, gid: entry.gid ?? 0, mode: entry.mode ?? (entry.file ? 0o600 : 0o755),
        isSymbolicLink: () => entry.link !== undefined, isDirectory: () => !entry.file && entry.link === undefined };
    },
    realpath: path => { if (!entries[path]) throw missing(); return entries[path]!.link ?? path; },
    readdir: path => Object.keys(entries).filter(key => key !== path && key.startsWith(path === '/' ? '/' : `${path}/`) && !key.slice(path === '/' ? 1 : path.length + 1).includes('/'))
      .map(key => key.slice(path === '/' ? 1 : path.length + 1)),
  };
}
const DIR = '/opt/magnus-agent';
const PACKAGE = `${DIR}/versions/4.4.1/node_modules/@hivemagnus/magnus-agent`;
/** What `npm install --prefix` and `install-service` leave when root runs them. */
const standard = (): Record<string, Entry> => ({
  '/': {}, '/opt': {}, [DIR]: {},
  [`${DIR}/.env`]: { file: true, mode: 0o600 },
  [`${DIR}/launcher`]: {}, [`${DIR}/launcher/launcher.mjs`]: { file: true, mode: 0o644 },
  [`${DIR}/versions`]: {}, [`${DIR}/versions/4.4.1`]: { mode: 0o700 }, [`${DIR}/versions/4.4.1/node_modules`]: {},
  [`${DIR}/versions/4.4.1/node_modules/@hivemagnus`]: {}, [PACKAGE]: {}, [`${PACKAGE}/dist`]: {}, [`${PACKAGE}/dist/index.js`]: { file: true },
  [`${DIR}/current`]: { link: `${DIR}/versions/4.4.1` }, [`${DIR}/last-good`]: { link: `${DIR}/versions/4.4.1` },
  [`${DIR}/node_modules`]: { link: `${DIR}/versions/4.4.1/node_modules` },
});
/** The tree an installer left to the account that ran it: every entry under the directory is that account's. */
const leftToInstaller = (uid = 1000): Record<string, Entry> => Object.fromEntries(Object.entries(standard())
  .map(([path, entry]) => [path, path === DIR || path.startsWith(`${DIR}/`) ? { ...entry, uid } : entry]));

describe('what a privileged agent requires of its install directory', () => {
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
    expect(installDirectoryProblems(DIR, host(leftToInstaller(), 1000))).toEqual([]);
    expect(inspectInstallDirectory(DIR, host(leftToInstaller(), 1000)).entries).toBe(0);
  });

  it('looks at every entry below the directory, not only at the directory and its first level', () => {
    // The directory, the launcher, versions/ and the links are root's: only a file deep inside is another account's.
    const report = inspectInstallDirectory(DIR, host({ ...standard(), [`${PACKAGE}/dist/index.js`]: { file: true, uid: 1000 } }));
    expect(report).toMatchObject({ root: DIR, outside: [], treeProblems: 1, truncated: false });
    expect(report.tree).toEqual([{ path: `${PACKAGE}/dist/index.js`, problem: 'belongs to uid 1000' }]);
    expect(report.entries).toBe(Object.keys(standard()).filter(path => path === DIR || path.startsWith(`${DIR}/`)).length);
  });

  it.each([
    ['a file another account owns', `${DIR}/.env`, { file: true, uid: 1000 }, 'belongs to uid 1000'],
    ['a directory another account owns', `${DIR}/launcher`, { uid: 1000 }, 'belongs to uid 1000'],
    ['a file every account may write', `${DIR}/launcher/launcher.mjs`, { file: true, mode: 0o666 }, 'is writable by every account'],
    ['a directory a group other than root\'s may write', `${PACKAGE}/dist`, { mode: 0o775, gid: 1000 }, 'is writable by group 1000'],
    ['a link another account owns', `${DIR}/current`, { uid: 1000, link: `${DIR}/versions/4.4.1` }, 'belongs to uid 1000'],
  ] as Array<[string, string, Entry, string]>)('reports %s anywhere in the tree', (_label, path, entry, problem) => {
    const report = inspectInstallDirectory(DIR, host({ ...standard(), [path]: entry }));
    expect(report.tree).toEqual([{ path, problem }]);
    expect(report.outside).toEqual([]);
  });

  it('counts every faulty entry and lists the first few, with the recursive fix', () => {
    const report = inspectInstallDirectory(DIR, host(leftToInstaller()));
    const all = Object.keys(standard()).filter(path => path === DIR || path.startsWith(`${DIR}/`)).length;
    expect(report.treeProblems).toBe(all);
    expect(report.tree).toHaveLength(5);
    const lines = installDirectoryProblems(DIR, host(leftToInstaller()));
    expect(lines[0]).toMatch(new RegExp(`^${all} entries under /opt/magnus-agent are not root's alone \\(/opt/magnus-agent belongs to uid 1000; .*; …\\): a privileged agent runs as root`));
    expect(lines.at(-1)).toBe("Fix: sudo chown -R -h root:root '/opt/magnus-agent' && sudo chmod -R go-w '/opt/magnus-agent', or run the agent unprivileged (magnus-agent install-service --unprivileged)");
  });

  it.each([
    ['another account owns a directory above it', { '/opt': { uid: 1000 } }, '/opt belongs to uid 1000, which can replace everything below it'],
    ['a directory above it is open to every account', { '/opt': { mode: 0o777 } }, '/opt is writable by every account'],
  ] as Array<[string, Record<string, Entry>, string]>)('reports that %s, with a fix that is not recursive', (_label, change, expected) => {
    const report = inspectInstallDirectory(DIR, host({ ...standard(), ...change }));
    expect(report.outside.map(entry => `${entry.path} ${entry.problem}`)).toEqual([expected]);
    expect(report.treeProblems).toBe(0);
    const lines = installDirectoryProblems(DIR, host({ ...standard(), ...change }));
    expect(lines.at(-1)).toMatch(/^Fix \(the agent never changes anything outside its install directory\): sudo chown -h root:root '\/opt' && sudo chmod go-w '\/opt'/);
    expect(lines.join('\n')).not.toContain('chown -R');
  });

  it('judges what a link names outside the directory, and the directories that lead there', () => {
    const entries = { ...standard(), '/srv': {}, '/srv/releases': { uid: 1000 }, '/srv/releases/4.4.1': { uid: 1000 }, '/srv/releases/4.4.1/index.js': { file: true, uid: 1000 },
      [`${DIR}/current`]: { link: '/srv/releases/4.4.1' } };
    const report = inspectInstallDirectory(DIR, host(entries));
    expect(report.treeProblems).toBe(0);
    expect(report.outside.map(entry => `${entry.path} ${entry.problem}`)).toEqual([
      '/srv/releases belongs to uid 1000, which can replace everything below it', '/srv/releases/4.4.1 belongs to uid 1000', '/srv/releases/4.4.1/index.js belongs to uid 1000']);
    // A link to something that is root's all the way is fine.
    const fine = { ...standard(), '/etc': {}, '/etc/magnus': { mode: 0o700 }, '/etc/magnus/agent.env': { file: true }, [`${DIR}/.env`]: { link: '/etc/magnus/agent.env' } };
    expect(installDirectoryProblems(DIR, host(fine))).toEqual([]);
  });

  it('resolves an install directory that is itself a link, and judges both ways to it', () => {
    const entries: Record<string, Entry> = { '/': {}, '/opt': {}, '/data': { uid: 1000 }, '/data/agent': {}, '/data/agent/.env': { file: true }, [DIR]: { link: '/data/agent' } };
    const report = inspectInstallDirectory(DIR, host(entries));
    expect(report.root).toBe('/data/agent');
    expect(report.outside).toEqual([{ path: '/data', problem: 'belongs to uid 1000, which can replace everything below it' }]);
  });

  it('reports an entry it cannot examine instead of passing over it', () => {
    const deps = host(standard());
    const lstat = deps.lstat;
    deps.lstat = path => { if (path === `${DIR}/versions`) throw Object.assign(new Error('denied'), { code: 'EACCES' }); return lstat(path); };
    expect(inspectInstallDirectory(DIR, deps).tree).toEqual([{ path: `${DIR}/versions`, problem: 'cannot be examined (EACCES)' }]);
    const unlisted = host(standard());
    const readdir = unlisted.readdir;
    unlisted.readdir = path => { if (path === `${DIR}/launcher`) throw Object.assign(new Error('denied'), { code: 'EIO' }); return readdir(path); };
    expect(inspectInstallDirectory(DIR, unlisted).tree).toEqual([{ path: `${DIR}/launcher`, problem: 'cannot be listed (EIO)' }]);
  });
});

describe('taking an install directory', () => {
  let base: string;
  let dir: string;
  let outside: string;
  // The test account stands in for root: ownership cannot change here (the container test covers it), modes and links can.
  // Its own group stands in for root's, whose write access is accepted, so the fixtures are open to every account.
  const self = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };
  const mode = (path: string): number => lstatSync(path).mode & 0o7777;
  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'magnus-install-take-')));
    dir = join(base, 'magnus-agent');
    outside = join(base, 'outside');
    mkdirSync(join(dir, 'versions/4.4.1/node_modules/@hivemagnus/magnus-agent/dist'), { recursive: true });
    mkdirSync(join(dir, 'launcher'));
    mkdirSync(outside);
    writeFileSync(join(dir, '.env'), 'A=1\n', { mode: 0o600 });
    writeFileSync(join(dir, 'launcher/launcher.mjs'), '// launcher\n');
    writeFileSync(join(dir, 'versions/4.4.1/node_modules/@hivemagnus/magnus-agent/dist/index.js'), '// agent\n');
    symlinkSync('versions/4.4.1', join(dir, 'current'));
    symlinkSync('current/node_modules', join(dir, 'node_modules'));
    for (const path of [dir, join(dir, 'launcher'), join(dir, 'versions'), join(dir, 'versions/4.4.1/node_modules/@hivemagnus/magnus-agent/dist')]) chmodSync(path, 0o777);
    for (const path of [join(dir, 'launcher/launcher.mjs'), join(dir, 'versions/4.4.1/node_modules/@hivemagnus/magnus-agent/dist/index.js')]) chmodSync(path, 0o666);
  });
  afterEach(() => { try { chmodSync(join(dir, 'locked'), 0o700); } catch { /* not made */ } rmSync(base, { recursive: true, force: true }); });

  it('removes group and other write from every directory and file, and keeps the rest of each mode', () => {
    const result = takeInstallOwnership(dir, self);
    expect(mode(dir)).toBe(0o755);
    expect(mode(join(dir, 'launcher'))).toBe(0o755);
    expect(mode(join(dir, 'launcher/launcher.mjs'))).toBe(0o644);
    expect(mode(join(dir, 'versions/4.4.1/node_modules/@hivemagnus/magnus-agent/dist/index.js'))).toBe(0o644);
    expect(mode(join(dir, '.env'))).toBe(0o600);
    expect(result).toMatchObject({ changed: 6, copied: 2, skipped: [], failed: [] });
    expect(readlinkSync(join(dir, 'current'))).toBe('versions/4.4.1');
    // Nothing is left to change: a second pass touches nothing.
    expect(takeInstallOwnership(dir, self).changed).toBe(0);
  });

  it('never follows a link: what it names outside the directory keeps its mode and content', () => {
    writeFileSync(join(outside, 'target.conf'), 'outside\n');
    chmodSync(join(outside, 'target.conf'), 0o666);
    mkdirSync(join(outside, 'tree'));
    chmodSync(join(outside, 'tree'), 0o777);
    writeFileSync(join(outside, 'tree/file'), 'x');
    chmodSync(join(outside, 'tree/file'), 0o666);
    symlinkSync(join(outside, 'target.conf'), join(dir, 'linked.conf'));
    symlinkSync(join(outside, 'tree'), join(dir, 'linked-tree'));
    takeInstallOwnership(dir, self);
    expect(mode(join(outside, 'target.conf'))).toBe(0o666);
    expect(mode(join(outside, 'tree'))).toBe(0o777);
    expect(mode(join(outside, 'tree/file'))).toBe(0o666);
    expect(lstatSync(join(dir, 'linked-tree')).isSymbolicLink()).toBe(true);
  });

  it('replaces a file with a fresh copy, so a handle opened before can no longer change what root runs', () => {
    const file = join(dir, 'launcher/launcher.mjs');
    const before = statSync(file);
    const handle = openSync(file, 'r+');
    try {
      takeInstallOwnership(dir, self);
      const after = statSync(file);
      expect(after.ino).not.toBe(before.ino);
      expect(Math.trunc(after.mtimeMs / 1000)).toBe(Math.trunc(before.mtimeMs / 1000));
      // The old handle still writes, but into a file nothing names any more.
      writeSync(handle, '// injected through a handle opened earlier\n', 0);
      expect(readFileSync(file, 'utf8')).toBe('// launcher\n');
    } finally { closeSync(handle); }
  });

  it('replaces a file that has another hard link with a copy, so the other name keeps its owner and mode', () => {
    writeFileSync(join(outside, 'shared.js'), 'shared content\n');
    chmodSync(join(outside, 'shared.js'), 0o666);
    linkSync(join(outside, 'shared.js'), join(dir, 'launcher/shared.js'));
    const before = statSync(join(outside, 'shared.js'));
    const result = takeInstallOwnership(dir, self);
    expect(result.copied).toBe(3);
    const inner = statSync(join(dir, 'launcher/shared.js'));
    const outer = statSync(join(outside, 'shared.js'));
    expect(inner.ino).not.toBe(outer.ino);
    expect(inner.nlink).toBe(1);
    expect(inner.mode & 0o7777).toBe(0o644);
    expect(readFileSync(join(dir, 'launcher/shared.js'), 'utf8')).toBe('shared content\n');
    expect(Math.trunc(inner.mtimeMs / 1000)).toBe(Math.trunc(before.mtimeMs / 1000));
    // The other name is exactly what it was: same file, same mode, one link.
    expect(outer.ino).toBe(before.ino);
    expect(outer.mode & 0o7777).toBe(0o666);
    expect(outer.nlink).toBe(1);
    expect(readFileSync(join(outside, 'shared.js'), 'utf8')).toBe('shared content\n');
    expect(existsSync(join(dir, 'launcher')) && lstatSync(join(dir, 'launcher')).isDirectory()).toBe(true);
  });

  it('drops set-id bits together with the write access', () => {
    const file = join(dir, 'launcher/helper');
    writeFileSync(file, '#!/bin/sh\n');
    chmodSync(file, 0o6777);
    takeInstallOwnership(dir, self);
    // Already this account's (standing in for root): the write bits go; a file taken from another account also loses its set-id bits.
    expect(mode(file) & 0o022).toBe(0);
  });

  it.skipIf(self.uid === 0)('reports an entry it cannot enter and goes on with the rest', () => {
    mkdirSync(join(dir, 'locked'));
    writeFileSync(join(dir, 'locked/file'), 'x');
    chmodSync(join(dir, 'locked'), 0o000);
    const result = takeInstallOwnership(dir, self);
    expect(result.failed).toEqual([{ path: join(dir, 'locked'), code: 'EACCES' }]);
    expect(mode(join(dir, 'launcher/launcher.mjs'))).toBe(0o644);
  });

  it('recognises an installed agent, and not a checkout where the package is a link', () => {
    expect(holdsInstalledAgent(dir)).toBe(true);
    const checkout = join(base, 'checkout');
    mkdirSync(join(checkout, 'packages/agent'), { recursive: true });
    mkdirSync(join(checkout, 'node_modules/@hivemagnus'), { recursive: true });
    symlinkSync('../../packages/agent', join(checkout, 'node_modules/@hivemagnus/magnus-agent'));
    expect(holdsInstalledAgent(checkout)).toBe(false);
    expect(holdsInstalledAgent(outside)).toBe(false);
    // The layout without the launcher: the package directly below node_modules, beside the agent's .env.
    const plain = join(base, 'plain');
    mkdirSync(join(plain, 'node_modules/@hivemagnus/magnus-agent'), { recursive: true });
    // A directory that merely has the package among its modules (a global prefix) is not the agent's own.
    expect(holdsInstalledAgent(plain)).toBe(false);
    writeFileSync(join(plain, '.env'), '');
    expect(holdsInstalledAgent(plain)).toBe(true);
  });
});

describe('what a start does about the install directory', () => {
  const clean: InstallDirectoryReport = { root: DIR, outside: [], tree: [], treeProblems: 0, entries: 3200, truncated: false };
  const foreign: InstallDirectoryReport = { ...clean, tree: [{ path: DIR, problem: 'belongs to uid 1000' }], treeProblems: 3200 };
  const takeover: InstallTakeover = { changed: 3200, copied: 1, previousOwners: [1000], skipped: [], failed: [], entries: 3199 };
  function deps(reports: InstallDirectoryReport[], overrides: Partial<InstallOwnershipDeps> = {}) {
    const calls: string[] = [];
    const records: unknown[] = [];
    const queue = [...reports];
    const value: InstallOwnershipDeps = {
      uid: 0, mode: 'take', agentVersion: '4.5.0', now: () => new Date('2026-12-03T10:00:00.000Z'),
      inspect: () => { calls.push('inspect'); return queue.length > 1 ? queue.shift()! : queue[0]!; },
      recognise: () => true,
      take: () => { calls.push('take'); return takeover; },
      record: (_dir, record) => { calls.push('record'); records.push(record); },
      ...overrides,
    };
    return { value, calls, records };
  }
  beforeEach(() => resetInstallOwnershipState());

  it('does nothing when the agent is not root, and nothing when the tree is already root\'s', () => {
    const unprivileged = deps([foreign], { uid: 1000 });
    expect(prepareInstallDirectory(DIR, unprivileged.value)).toEqual({ state: 'not-applicable' });
    expect(unprivileged.calls).toEqual([]);
    const fine = deps([clean]);
    expect(prepareInstallDirectory(DIR, fine.value)).toEqual({ state: 'ok', notes: [] });
    expect(fine.calls).toEqual(['inspect']);
  });

  it('takes a tree an installer left to another account, checks it again and records it', () => {
    const run = deps([foreign, clean]);
    const outcome = prepareInstallDirectory(DIR, run.value);
    expect(run.calls).toEqual(['inspect', 'take', 'inspect', 'record']);
    expect(outcome).toMatchObject({ state: 'taken', record: { version: 1, takenAt: '2026-12-03T10:00:00.000Z', agentVersion: '4.5.0', previousOwners: [1000], changed: 3200, copied: 1, skipped: 0 } });
    expect(run.records).toHaveLength(1);
    expect(reportedInstallOwnership(DIR)).toMatchObject({ takenAt: '2026-12-03T10:00:00.000Z', previousOwners: [1000] });
    expect(planInstallDirectory(DIR, deps([foreign]).value)).toMatchObject({ action: 'take' });
  });

  it('takes it once more when another root process wrote for the old owner in between, then gives up', () => {
    const late: InstallDirectoryReport = { ...clean, tree: [{ path: `${DIR}/trial-alive.json`, problem: 'belongs to uid 1000' }], treeProblems: 1 };
    const healed = deps([foreign, late, clean]);
    expect(prepareInstallDirectory(DIR, healed.value).state).toBe('taken');
    expect(healed.calls).toEqual(['inspect', 'take', 'inspect', 'take', 'inspect', 'record']);
    const stuck = deps([foreign, late, late], { take: () => ({ ...takeover, failed: [{ path: `${DIR}/trial-alive.json`, code: 'EPERM' }] }) });
    const outcome = prepareInstallDirectory(DIR, stuck.value);
    expect(outcome).toMatchObject({ state: 'refused', reason: expect.stringContaining('trial-alive.json (EPERM)') });
    expect(stuck.calls.filter(call => call === 'record')).toEqual([]);
  });

  it.each([
    ['a directory above it is another account\'s', { ...foreign, outside: [{ path: '/opt', problem: 'belongs to uid 1000, which can replace everything below it' }] }, {}, /changes nothing outside its install directory/],
    ['only a directory above it is wrong', { ...clean, outside: [{ path: '/opt', problem: 'is writable by every account' }] }, {}, /changes nothing outside/],
    ['the operator chose refuse', foreign, { mode: 'refuse' as const }, /MAGNUS_AGENT_INSTALL_OWNERSHIP=refuse/],
    ['the directory holds no installed agent', foreign, { recognise: () => false }, /source checkout is never taken over/],
  ] as Array<[string, InstallDirectoryReport, Partial<InstallOwnershipDeps>, RegExp]>)('refuses, and changes nothing, when %s', (_label, report, overrides, reason) => {
    const run = deps([report], overrides);
    const outcome = prepareInstallDirectory(DIR, run.value);
    expect(outcome.state).toBe('refused');
    if (outcome.state === 'refused') { expect(outcome.reason).toMatch(reason); expect(outcome.lines.length).toBeGreaterThan(0); }
    expect(run.calls).toEqual(['inspect']);
    expect(planInstallDirectory(DIR, deps([report], overrides).value)).toMatchObject({ action: 'refuse' });
  });

  it('does not refuse a tree because the walk reached its limit: it says so, and still takes what is wrong', () => {
    const large: InstallDirectoryReport = { ...clean, entries: INSTALL_WALK_LIMIT, truncated: true };
    expect(prepareInstallDirectory(DIR, deps([large]).value)).toEqual({ state: 'ok', notes: [`${DIR} holds more than ${INSTALL_WALK_LIMIT} entries; only the first ${INSTALL_WALK_LIMIT} were examined`] });
    expect(installProblemLines(large)).toEqual([]);
    expect(installNotes(large)).toEqual([`${DIR} holds more than ${INSTALL_WALK_LIMIT} entries; only the first ${INSTALL_WALK_LIMIT} were examined`]);
    const run = deps([{ ...foreign, truncated: true }, large]);
    expect(prepareInstallDirectory(DIR, run.value).state).toBe('taken');
  });

  it('refuses when the tree cannot be changed at all (a read-only file system)', () => {
    const run = deps([foreign], { take: () => { throw Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' }); } });
    expect(prepareInstallDirectory(DIR, run.value)).toMatchObject({ state: 'refused', reason: expect.stringContaining('read-only file system') });
  });

  it('reads the mode from the environment, defaulting to take', () => {
    expect(installOwnershipMode({})).toBe('take');
    expect(installOwnershipMode({ MAGNUS_AGENT_INSTALL_OWNERSHIP: 'REFUSE' })).toBe('refuse');
    expect(installOwnershipMode({ MAGNUS_AGENT_INSTALL_OWNERSHIP: 'anything-else' })).toBe('take');
  });
});

describe('start-up, `magnus-agent check` and the record', () => {
  const base = { NODE_ENV: 'production', CONTROL_API_URL: 'https://magnus.example.com:4000',
    TLS_CERT_PATH: '/opt/magnus-agent/certs/agent.crt', TLS_KEY_PATH: '/opt/magnus-agent/certs/agent.key' };
  let dir: string;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'magnus-install-trust-')));
    writeFileSync(join(dir, '.env'), '', { mode: 0o600 });
    for (const [key, value] of Object.entries(base)) vi.stubEnv(key, value);
    vi.stubEnv('AGENT_INSTALL_DIR', dir);
    resetInstallOwnershipState();
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.resetModules(); rmSync(dir, { recursive: true, force: true }); });

  // The test account owns the temporary directory: to a root agent that is another account's directory.
  it.skipIf(process.getuid?.() === 0)('a root agent whose install directory is still another account\'s gets a configuration error with the recursive fix', async () => {
    vi.spyOn(process, 'geteuid').mockReturnValue(0);
    const errors = (await import('./env.js')).configurationErrors();
    expect(errors.some(error => error.startsWith(`2 entries under ${dir} are not root's alone (${dir} belongs to uid ${process.getuid?.()}`))).toBe(true);
    expect(errors).toContain(`Fix: sudo chown -R -h root:root '${dir}' && sudo chmod -R go-w '${dir}', or run the agent unprivileged (magnus-agent install-service --unprivileged)`);
    // `check` judges the directory itself, to say what a start would do.
    expect((await import('./env.js')).configurationErrors({ installDirectory: false })).toEqual([]);
  });

  it('an unprivileged agent is not held to it', async () => {
    vi.stubEnv('MAGNUS_AGENT_PRIVILEGED', 'false');
    expect((await import('./env.js')).configurationErrors()).toEqual([]);
  });

  it('keeps the record of a takeover where the heartbeat finds it', () => {
    expect(installOwnershipRecord(dir)).toBeNull();
    expect(reportedInstallOwnership(dir)).toBeNull();
    resetInstallOwnershipState();
    const outcome = prepareInstallDirectory(dir, { uid: 0, mode: 'take', agentVersion: '4.5.0', recognise: () => true, take: () => ({ changed: 2, copied: 0, previousOwners: [1000], skipped: [], failed: [], entries: 1 }),
      inspect: (() => { let first = true; return () => { const report: InstallDirectoryReport = { root: dir, outside: [], tree: [], treeProblems: first ? 2 : 0, entries: 2, truncated: false }; first = false; return report; }; })() });
    expect(outcome.state).toBe('taken');
    expect(installOwnershipRecord(dir)).toMatchObject({ version: 1, agentVersion: '4.5.0', previousOwners: [1000], changed: 2 });
    expect(lstatSync(join(dir, '.magnus/install-ownership.json')).mode & 0o777).toBe(0o600);
    resetInstallOwnershipState();
    expect(reportedInstallOwnership(dir)?.previousOwners).toEqual([1000]);
  });
});
