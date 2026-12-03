import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  OWNER_FS_CHILD_SCRIPT, OwnerFsError, ownerFs, ownerFsEnvironment, readUnchanged, removeTree, writeOp,
  type OwnerFsDeps, type OwnerFsRequest, type OwnerFsSpawn,
} from './owner-fs.js';

const ACCOUNT = { name: 'operator', uid: 1000, gid: 1000, home: '/home/operator' };

type Entry = { uid: number; mode?: number; directory?: boolean };
/** A root agent's view of a host: who owns each path component. */
function host(entries: Record<string, Entry>, extra: Partial<OwnerFsDeps> = {}): Partial<OwnerFsDeps> {
  const missing = () => Object.assign(new Error('missing'), { code: 'ENOENT' });
  return {
    euid: 0,
    pathEnv: '/usr/bin',
    lstat: async path => {
      const entry = entries[path];
      if (!entry) throw missing();
      return { uid: entry.uid, mode: entry.mode ?? 0o755, isSymbolicLink: () => false, isDirectory: () => entry.directory ?? true };
    },
    realpath: async path => { if (!entries[path]) throw missing(); return path; },
    account: async uid => (uid === ACCOUNT.uid ? ACCOUNT : null),
    nodeCandidates: ['/usr/bin/node'],
    ...extra,
  };
}
const HOME_TREE: Record<string, Entry> = {
  '/': { uid: 0 }, '/home': { uid: 0 }, '/home/operator': { uid: 1000 }, '/home/operator/.hermes': { uid: 1000 },
  '/root': { uid: 0, mode: 0o700 }, '/root/.hermes': { uid: 0, mode: 0o700 }, '/srv': { uid: 0, mode: 0o777 },
};

describe('file work in an account\'s tree: who does it', () => {
  it('hands every operation to a child running as the controlling account, with a fixed environment and no ownership change', async () => {
    const spawned: OwnerFsSpawn[] = [];
    const secret = 'fixture-node-secret-0000000000000000';
    const previous = process.env['NODE_MANAGER_SECRET'];
    process.env['NODE_MANAGER_SECRET'] = secret;
    try {
      const files = await ownerFs('/home/operator/.hermes', host(HOME_TREE, {
        spawnChild: async options => { spawned.push(options); return JSON.stringify({ results: [{ ok: true, bytes: 2, mode: 0o600 }] }); },
      }));
      expect(files.account).toEqual(ACCOUNT);
      await files.write('/home/operator/.hermes/.env', 'A=1\n', { mode: 0o600, owner: { uid: 0, gid: 0 } });
    } finally { if (previous === undefined) delete process.env['NODE_MANAGER_SECRET']; else process.env['NODE_MANAGER_SECRET'] = previous; }
    expect(spawned).toHaveLength(1);
    const child = spawned[0]!;
    expect(child).toMatchObject({ command: '/usr/bin/node', uid: 1000, gid: 1000, cwd: '/' });
    expect(child.args).toEqual(['-e', OWNER_FS_CHILD_SCRIPT]);
    expect(child.env).toEqual({ PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/home/operator', USER: 'operator', LOGNAME: 'operator', LANG: 'C' });
    // Nothing of the agent's own environment reaches the child, by any route.
    expect(JSON.stringify(child)).not.toContain(secret);
    const request = JSON.parse(child.input) as OwnerFsRequest;
    expect(request.base).toBe('/home/operator/.hermes');
    expect(request.ops).toEqual([{ op: 'write', path: '/home/operator/.hermes/.env', data: Buffer.from('A=1\n').toString('base64'), mode: 0o600 }]);
  });

  it('works in its own process when the agent is not root, or when root alone controls the tree', async () => {
    const never = async (): Promise<string> => { throw new Error('no child expected'); };
    expect((await ownerFs('/home/operator/.hermes', host(HOME_TREE, { euid: 1000, spawnChild: never }))).account).toBeNull();
    expect((await ownerFs('/root/.hermes', host(HOME_TREE, { spawnChild: never }))).account).toBeNull();
  });

  it('refuses a tree any account could replace, and a controlling uid without an account', async () => {
    await expect(ownerFs('/srv/hermes', host(HOME_TREE))).rejects.toThrow(/can be replaced by any account/);
    await expect(ownerFs('/home/operator/.hermes', host({ ...HOME_TREE, '/home/operator': { uid: 4242 } }))).rejects.toThrow(/has no account/);
  });

  it('refuses a path outside the tree before anything runs', async () => {
    let started = 0;
    const files = await ownerFs('/home/operator/.hermes', host(HOME_TREE, { spawnChild: async () => { started++; return '{}'; } }));
    for (const path of ['/etc/ld.so.preload', '/home/operator/.hermes/../.ssh/authorized_keys', '/home/operator/.hermes-other/x', 'relative'])
      await expect(files.write(path, 'x')).rejects.toMatchObject({ code: expect.stringMatching(/^E(ACCES|INVAL)$/) });
    expect(started).toBe(0);
  });

  it('tries the next Node.js program when the account cannot start one, and says so when none can be started', async () => {
    const tried: string[] = [];
    const spawnChild = async (options: OwnerFsSpawn): Promise<string> => {
      tried.push(options.command);
      if (options.command === '/root/.nvm/node') throw Object.assign(new Error('spawn EACCES'), { code: 'EACCES' });
      return JSON.stringify({ results: [{ ok: true, entries: [] }] });
    };
    const files = await ownerFs('/home/operator/.hermes', host(HOME_TREE, { spawnChild, nodeCandidates: ['/root/.nvm/node', '/usr/bin/node'] }));
    await expect(files.list('/home/operator/.hermes')).resolves.toEqual([]);
    expect(tried).toEqual(['/root/.nvm/node', '/usr/bin/node']);
    const none = await ownerFs('/home/operator/.hermes', host(HOME_TREE, { spawnChild, nodeCandidates: ['/root/.nvm/node'] }));
    await expect(none.list('/home/operator/.hermes')).rejects.toThrow(/No Node\.js program that operator can run/);
  });

  it('reads a file the account may not read only as a private file of root, and only when asked to', async () => {
    const denied = async (): Promise<string> => JSON.stringify({ results: [{ ok: false, code: 'EACCES', message: 'permission denied' }] });
    const fallback: string[] = [];
    const files = await ownerFs('/home/operator/.hermes', host(HOME_TREE, { spawnChild: denied,
      readRootOwned: async path => { fallback.push(path); return Buffer.from('{"revision":3}'); } }));
    await expect(files.read('/home/operator/.hermes/marker.json')).rejects.toMatchObject({ code: 'EACCES' });
    expect(fallback).toEqual([]);
    expect((await files.read('/home/operator/.hermes/marker.json', { rootOwnedFallback: true })).data.toString()).toBe('{"revision":3}');
    expect(fallback).toEqual(['/home/operator/.hermes/marker.json']);
  });

  it('never accepts an answer that does not cover every operation', async () => {
    const files = await ownerFs('/home/operator/.hermes', host(HOME_TREE, { spawnChild: async () => JSON.stringify({ results: [] }) }));
    await expect(files.list('/home/operator/.hermes')).rejects.toMatchObject({ code: 'EPROTO' });
    const garbled = await ownerFs('/home/operator/.hermes', host(HOME_TREE, { spawnChild: async () => 'not json' }));
    await expect(garbled.list('/home/operator/.hermes')).rejects.toMatchObject({ code: 'EPROTO' });
  });

  it('names the fixed environment from the account alone', () => {
    expect(Object.keys(ownerFsEnvironment(ACCOUNT)).sort()).toEqual(['HOME', 'LANG', 'LOGNAME', 'PATH', 'USER']);
  });
});

describe('file operations', () => {
  let base: string;
  let outside: string;
  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'magnus-owner-fs-')));
    outside = await realpath(await mkdtemp(join(tmpdir(), 'magnus-owner-fs-outside-')));
  });
  afterEach(async () => { await rm(base, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); });

  /** Runs the serialized worker in a real child, as the test's own account. */
  const realChild = async (options: OwnerFsSpawn): Promise<string> => {
    const child = spawnSync(process.execPath, options.args, { input: options.input, env: options.env, cwd: options.cwd, encoding: 'utf8' });
    if (child.status !== 0) throw new Error(child.stderr);
    return child.stdout;
  };
  /** The same operations in this process and in a child: both must behave alike. */
  const modes = (): Array<[string, Partial<OwnerFsDeps>]> => {
    const own = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };
    return [
      ['in the agent\'s own process', { euid: 1000 }],
      ['in a child given the operations as data', { euid: 0, account: async () => ({ name: 'operator', home: base, ...own }), spawnChild: realChild,
        nodeCandidates: [process.execPath], lstat: async () => ({ uid: own.uid || 1000, mode: 0o755, isSymbolicLink: () => false, isDirectory: () => true }),
        realpath: async path => path }],
    ];
  };

  for (const [label, deps] of modes()) {
    it(`writes atomically, keeps or sets the mode, and reads back (${label})`, async () => {
      const files = await ownerFs(base, deps);
      const path = join(base, '.env');
      await files.write(path, 'TOKEN=one\n');
      expect((await lstat(path)).mode & 0o777).toBe(0o600);
      await files.write(path, 'TOKEN=two\n');
      expect(await readFile(path, 'utf8')).toBe('TOKEN=two\n');
      await files.write(path, 'TOKEN=three\n', { mode: 0o640 });
      const file = await files.read(path);
      expect(file.data.toString('utf8')).toBe('TOKEN=three\n');
      expect(file.mode & 0o777).toBe(0o640);
      expect((await files.list(base)).map(entry => entry.name)).toEqual(['.env']);
      await expect(files.write(path, 'again', { exclusive: true })).rejects.toMatchObject({ code: 'EEXIST' });
      await expect(files.read(path, { maxBytes: 4 })).rejects.toMatchObject({ code: 'EFBIG' });
      expect(await files.readOptional(join(base, 'absent'))).toBeNull();
    });

    it(`replaces a planted link instead of writing through it, and refuses to read through one (${label})`, async () => {
      const files = await ownerFs(base, deps);
      const target = join(outside, 'victim');
      await writeFile(target, 'untouched\n');
      await symlink(target, join(base, '.env'));
      await expect(files.read(join(base, '.env'))).rejects.toMatchObject({ code: 'ELOOP' });
      await files.write(join(base, '.env'), 'TOKEN=one\n');
      expect(await readFile(target, 'utf8')).toBe('untouched\n');
      expect((await lstat(join(base, '.env'))).isFile()).toBe(true);
      // Only an explicit `follow` reads and writes what a link points to.
      await symlink(target, join(base, 'linked'));
      expect((await files.read(join(base, 'linked'), { follow: true })).data.toString()).toBe('untouched\n');
      await files.write(join(base, 'linked'), 'followed\n', { follow: true });
      expect(await readFile(target, 'utf8')).toBe('followed\n');
      expect((await lstat(join(base, 'linked'))).isSymbolicLink()).toBe(true);
    });

    it(`stages a tree, swaps directories and links, walks and removes (${label})`, async () => {
      const files = await ownerFs(base, deps);
      const staging = join(base, '.staging');
      const ops = [
        { op: 'mkdir' as const, path: staging, mode: 0o700, exclusive: true },
        writeOp(join(staging, 'SKILL.md'), '---\nname: example\n---\n', { mode: 0o644, parents: true, exclusive: true }),
        writeOp(join(staging, 'scripts/run.sh'), '#!/bin/sh\n', { mode: 0o755, parents: true, exclusive: true }),
        { op: 'rename' as const, from: staging, to: join(base, 'skill'), noReplace: true },
      ];
      const results = await files.batch(ops);
      expect(results.every(result => result.ok)).toBe(true);
      expect((await files.walk(join(base, 'skill'))).map(entry => `${entry.type}:${entry.path}:${entry.mode.toString(8)}`))
        .toEqual(['file:SKILL.md:644', `dir:scripts:${((await lstat(join(base, 'skill/scripts'))).mode & 0o7777).toString(8)}`, 'file:scripts/run.sh:755']);
      expect(await files.digest(join(base, 'skill/SKILL.md'))).toMatch(/^[a-f0-9]{64}$/);
      await mkdir(join(base, 'revisions/1'), { recursive: true });
      await mkdir(join(base, 'revisions/2'));
      await files.symlink(join(base, 'current'), 'revisions/1');
      await files.symlink(join(base, 'current'), 'revisions/2');
      expect(await readlink(join(base, 'current'))).toBe('revisions/2');
      expect(await files.readlink(join(base, 'current'))).toBe('revisions/2');
      expect((await files.stat(join(base, 'current')))?.type).toBe('link');
      expect((await files.stat(join(base, 'current'), { follow: true }))?.type).toBe('dir');
      await expect(files.symlink(join(base, 'skill'), 'revisions/1')).rejects.toMatchObject({ code: 'EEXIST' });
      await expect(files.rename(join(base, 'revisions/1'), join(base, 'revisions/2'), { noReplace: true })).rejects.toMatchObject({ code: 'EEXIST' });
      await files.remove(join(base, 'skill'), { recursive: true });
      expect(await files.stat(join(base, 'skill'))).toBeNull();
    });

    it(`refuses a link or a file where a directory is expected, and stops a batch at the first failure (${label})`, async () => {
      const files = await ownerFs(base, deps);
      await symlink(outside, join(base, 'skills'));
      await expect(files.mkdir(join(base, 'skills'), { recursive: true })).rejects.toMatchObject({ code: 'ELOOP' });
      const results = await files.batch([
        { op: 'read', path: join(base, 'absent'), optional: true },
        { op: 'mkdir', path: join(base, 'skills') },
        writeOp(join(base, 'never'), 'x'),
      ]);
      expect(results.map(result => result.ok ? 'ok' : result.code)).toEqual(['ENOENT', 'ELOOP', 'ECANCELED']);
      expect(await files.stat(join(base, 'never'))).toBeNull();
    });
  }

  it('removes a handed-over directory as the account that controls it', async () => {
    const directory = join(base, 'installer');
    await mkdir(directory);
    await writeFile(join(directory, 'install.sh'), '#!/bin/sh\n');
    await removeTree(directory);
    await expect(lstat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reads a polled file again only when its metadata changed', async () => {
    let children = 0;
    const own = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };
    const files = await ownerFs(base, { euid: 0, account: async () => ({ name: 'operator', home: base, ...own }), nodeCandidates: [process.execPath],
      spawnChild: async options => { children++; return realChild(options); },
      lstat: async () => ({ uid: own.uid || 1000, mode: 0o755, isSymbolicLink: () => false, isDirectory: () => true }), realpath: async path => path });
    const path = join(base, '.env');
    await writeFile(path, 'TOKEN=one\n', { mode: 0o600 });
    children = 0;
    expect((await readUnchanged(files, path)).data.toString()).toBe('TOKEN=one\n');
    expect((await readUnchanged(files, path)).data.toString()).toBe('TOKEN=one\n');
    expect(children).toBe(1);
    await writeFile(path, 'TOKEN=other-value\n');
    expect((await readUnchanged(files, path)).data.toString()).toBe('TOKEN=other-value\n');
    expect(children).toBe(2);
    // Swapped for a link: the cached bytes are not served, and the link is refused.
    await rm(path);
    await symlink(join(outside, 'victim'), path);
    await expect(readUnchanged(files, path)).rejects.toBeInstanceOf(OwnerFsError);
  });
});
