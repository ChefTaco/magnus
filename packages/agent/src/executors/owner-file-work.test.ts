/**
 * A root agent's file work inside an account's home: every caller hands it to the account
 * (`utils/owner-fs.ts`) instead of reading or writing by path itself. The fake below stands in for
 * the child process: it records who the work was handed to and then runs the same operations.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as nodeCrypto from 'node:crypto';
import * as nodeFs from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';
import { join } from 'node:path';
import { replaceToken } from '../credential-renewal.js';
import { performOwnerFsOps, type OwnerFsDeps, type OwnerFsRequest, type OwnerFsSpawn } from '../utils/owner-fs.js';
import { writeProfileEnv } from './ardent-manager.js';
import { configureHermes } from './hermes-manager.js';

const ACCOUNT_UID = 1000;

/** A root agent, a home the account owns, and a child that records what it was asked to do. */
function rootAgent(home: string): { deps: Partial<OwnerFsDeps>; children: OwnerFsSpawn[]; requests: OwnerFsRequest[] } {
  const children: OwnerFsSpawn[] = [];
  const requests: OwnerFsRequest[] = [];
  const deps: Partial<OwnerFsDeps> = {
    euid: 0,
    pathEnv: '/usr/bin',
    // Everything from the home down belongs to the account; the path above it to root.
    lstat: async path => ({ uid: path === home || path.startsWith(`${home}/`) ? ACCOUNT_UID : 0, mode: 0o755, isSymbolicLink: () => false, isDirectory: () => true }),
    realpath: async path => path,
    account: async uid => (uid === ACCOUNT_UID ? { name: 'operator', uid: ACCOUNT_UID, gid: ACCOUNT_UID, home } : null),
    nodeCandidates: ['/usr/bin/node'],
    spawnChild: async options => {
      children.push(options);
      const request = JSON.parse(options.input) as OwnerFsRequest;
      requests.push(request);
      return JSON.stringify(performOwnerFsOps(nodeFs, nodePath, nodeCrypto, request));
    },
  };
  return { deps, children, requests };
}

describe('a root agent does file work in an account\'s home as that account', () => {
  let home: string;
  let rootOnly: string;
  beforeEach(async () => {
    home = await realpath(await mkdtemp(join(tmpdir(), 'magnus-owner-work-')));
    rootOnly = await realpath(await mkdtemp(join(tmpdir(), 'magnus-owner-work-root-')));
  });
  afterEach(async () => { await rm(home, { recursive: true, force: true }); await rm(rootOnly, { recursive: true, force: true }); });

  it('sets an Ardent profile key through the account, without changing ownership itself', async () => {
    const profile = join(home, '.ardent/profiles/example');
    await mkdir(profile, { recursive: true });
    await writeFile(join(profile, '.env'), 'ARDENT_API_TOKEN=private-fixture-token\n', { mode: 0o600 });
    const agent = rootAgent(home);
    expect(await writeProfileEnv(profile, 'ARDENT_INSTANCE_REF', 'node-1.example', agent.deps)).toBe(true);
    expect(await readFile(join(profile, '.env'), 'utf8')).toBe('ARDENT_API_TOKEN=private-fixture-token\nARDENT_INSTANCE_REF=node-1.example\n');
    expect((await lstat(join(profile, '.env'))).mode & 0o777).toBe(0o600);
    expect(agent.children.length).toBeGreaterThan(0);
    for (const child of agent.children) expect(child).toMatchObject({ uid: ACCOUNT_UID, gid: ACCOUNT_UID });
    // The request carries no owner to apply: the file is the account's because the account wrote it.
    expect(JSON.stringify(agent.requests)).not.toContain('"owner"');
    expect(agent.requests.every(request => request.base === profile)).toBe(true);
  });

  it('writes a Hermes home through the account, including the plugin files and the private env file', async () => {
    const hermes = join(home, '.hermes');
    const agent = rootAgent(home);
    await configureHermes({ hermesHome: hermes, hermesBin: join(home, 'bin/hermes') }, {
      router: { baseUrl: 'https://router.example.com/v1', model: 'magnus/auto', apiKey: 'router-fixture-key' },
      hiveMem: { apiUrl: 'https://hivemem.example.com', token: 'hive-fixture-token', workspaceId: 'default', defaultScope: 'private', recallMode: 'hybrid',
        pluginFiles: [{ path: '__init__.py', content: '# fixture plugin\n' }] },
    }, agent.deps);
    expect(await readFile(join(hermes, '.env'), 'utf8')).toContain('MAGNUS_ROUTER_API_KEY=router-fixture-key\n');
    expect((await lstat(join(hermes, '.env'))).mode & 0o777).toBe(0o600);
    expect(await readFile(join(hermes, 'config.yaml'), 'utf8')).toContain('provider: hivemem');
    expect(await readFile(join(hermes, 'plugins/memory/hivemem/__init__.py'), 'utf8')).toBe('# fixture plugin\n');
    const written = agent.requests.flatMap(request => request.ops).filter(op => op.op === 'write').map(op => (op as { path: string }).path.slice(hermes.length + 1)).sort();
    expect(written).toEqual(['.env', '.magnus-managed.json', 'config.yaml', 'hivemem.json', 'plugins/memory/hivemem/__init__.py']);
    for (const child of agent.children) expect(child).toMatchObject({ uid: ACCOUNT_UID, gid: ACCOUNT_UID });
  });

  it('replaces a renewed credential through the account, and refuses a credential file that is a link', async () => {
    const hermes = join(home, '.hermes');
    await mkdir(hermes);
    const file = join(hermes, '.env');
    await writeFile(file, 'OTHER=1\nHERMES_HIVEMEM_TOKEN=old.fixture.token\n', { mode: 0o600 });
    const agent = rootAgent(home);
    await replaceToken(file, 'HERMES_HIVEMEM_TOKEN', 'new.fixture.token', agent.deps);
    expect(await readFile(file, 'utf8')).toBe('OTHER=1\nHERMES_HIVEMEM_TOKEN=new.fixture.token\n');
    expect((await lstat(file)).mode & 0o777).toBe(0o600);
    for (const child of agent.children) expect(child).toMatchObject({ uid: ACCOUNT_UID, gid: ACCOUNT_UID });
    expect(JSON.stringify(agent.requests)).not.toContain('"owner"');

    const victim = join(rootOnly, 'agent.env');
    await writeFile(victim, 'HERMES_HIVEMEM_TOKEN=agent.fixture.token\n', { mode: 0o600 });
    await rm(file);
    await symlink(victim, file);
    await expect(replaceToken(file, 'HERMES_HIVEMEM_TOKEN', 'new.fixture.token', agent.deps)).rejects.toThrow('Unsafe credential file');
    expect(await readFile(victim, 'utf8')).toBe('HERMES_HIVEMEM_TOKEN=agent.fixture.token\n');
  });
});
