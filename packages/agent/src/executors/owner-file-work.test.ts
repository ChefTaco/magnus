/**
 * A root agent's file work inside an account's home: every caller hands it to the account
 * (`utils/owner-fs.ts`) instead of reading or writing by path itself. The fake below stands in for
 * the child process: it records who the work was handed to and then runs the same operations.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as nodeCrypto from 'node:crypto';
import * as nodeFs from 'node:fs';
import { createServer, type Server } from 'node:http';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';
import { join } from 'node:path';
import { replaceToken } from '../credential-renewal.js';
import { performOwnerFsOps, type OwnerFsDeps, type OwnerFsRequest, type OwnerFsSpawn } from '../utils/owner-fs.js';
import { agentEnvironmentToken, handStagedArchive, readArdentState, writeProfileEnv } from './ardent-manager.js';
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
    // A Hermes that answers at once: the state read that follows the write is not what is under test.
    await mkdir(join(home, 'bin'));
    await writeFile(join(home, 'bin/hermes'), "#!/bin/sh\nif [ \"$1\" = gateway ]; then echo stopped; else echo 'Hermes Agent v0.12.0'; fi\n", { mode: 0o755 });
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

describe('the staged Ardent archive reaches the owner without the owner reading the agent\'s directory', () => {
  let home: string;
  let agentDirectory: string;
  beforeEach(async () => {
    home = await realpath(await mkdtemp(join(tmpdir(), 'magnus-owner-stage-')));
    agentDirectory = await realpath(await mkdtemp(join(tmpdir(), 'magnus-agent-dir-')));
  });
  afterEach(async () => { await rm(home, { recursive: true, force: true }); await rm(agentDirectory, { recursive: true, force: true }); });

  it('the agent reads and checks the archive, and the owner writes those bytes into its own stage', async () => {
    const archive = join(agentDirectory, 'ardent-package.tgz');
    const bytes = Buffer.from('fixture archive bytes');
    await writeFile(archive, bytes, { mode: 0o600 });
    const sha256 = nodeCrypto.createHash('sha256').update(bytes).digest('hex');
    const stage = join(home, '.local/share/.ardent-install-fixture');
    await mkdir(stage, { recursive: true });
    const agent = rootAgent(home);
    expect((await handStagedArchive(archive, join(stage, 'core-package.tgz'), sha256, agent.deps)).equals(bytes)).toBe(true);
    expect(await readFile(join(stage, 'core-package.tgz'))).toEqual(bytes);
    expect((await lstat(join(stage, 'core-package.tgz'))).mode & 0o777).toBe(0o600);
    // The only thing done as the owner is one write inside the stage: nothing as the owner names the agent's directory.
    expect(agent.children).toHaveLength(1);
    expect(agent.children[0]).toMatchObject({ uid: ACCOUNT_UID, gid: ACCOUNT_UID });
    expect(agent.requests[0]!.base).toBe(stage);
    expect(JSON.stringify(agent.requests)).not.toContain(agentDirectory);
    // A staged file that is not the release is never handed over, and an existing file is not replaced.
    await expect(handStagedArchive(archive, join(stage, 'other.tgz'), 'f'.repeat(64), agent.deps)).rejects.toThrow('differs from the staged release');
    await expect(handStagedArchive(archive, join(stage, 'core-package.tgz'), sha256, agent.deps)).rejects.toMatchObject({ code: 'EEXIST' });
  });
});

describe('an Ardent profile cannot have the agent send its own settings as a management token', () => {
  const servers: Server[] = [];
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map(server => new Promise(resolve => server.close(resolve))));
    await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  });

  it('takes a token from the agent environment only under an ARDENT_ name that is not an agent setting', () => {
    const env = { NODE_MANAGER_SECRET: 'agent-secret', HERMES_REGISTRY_TOKEN: 'registry', LOG_INGEST_TOKEN: 'log', CONTROL_API_URL: 'https://magnus.example.com',
      ARDENT_OWNER_USER: 'operator', ARDENT_HOME: '/home/operator/.ardent', ARDENT_API_TOKEN: 'profile-token', PATH: '/usr/bin' };
    for (const name of ['NODE_MANAGER_SECRET', 'HERMES_REGISTRY_TOKEN', 'LOG_INGEST_TOKEN', 'CONTROL_API_URL', 'ARDENT_OWNER_USER', 'ARDENT_HOME', 'PATH'])
      expect(agentEnvironmentToken(name, env)).toBeUndefined();
    expect(agentEnvironmentToken('ARDENT_API_TOKEN', env)).toBe('profile-token');
  });

  it('never sends an agent credential to the port a profile names', async () => {
    const seen: string[] = [];
    const server = createServer((request, response) => {
      seen.push(String(request.headers.authorization));
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ profile: 'example', product: 'Ardent' }));
    });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Fixture listener absent');
    const home = await mkdtemp(join(tmpdir(), 'magnus-ardent-token-env-'));
    dirs.push(home);
    const profile = join(home, '.ardent/profiles/example');
    await mkdir(profile, { recursive: true });
    // The profile names one of the agent's own secrets as its token variable.
    await writeFile(join(profile, 'config.yaml'), `schema_version: 1\nprofile: example\nname: Example\nexecution:\n  backend: llamacpp\napi:\n  host: 127.0.0.1\n  port: ${address.port}\n  token_env: NODE_MANAGER_SECRET\na2a:\n  enabled: false\n`);
    await writeFile(join(profile, '.env'), 'NODE_MANAGER_SECRET=profile-fixture-token-value\n', { mode: 0o600 });
    const previous = process.env['NODE_MANAGER_SECRET'];
    process.env['NODE_MANAGER_SECRET'] = 'fixture-agent-secret-0000000000000000';
    try {
      await readArdentState({ owner: 'fixture', home, root: join(home, '.ardent'), install: join(home, '.local/share/ardent') });
    } finally { if (previous === undefined) delete process.env['NODE_MANAGER_SECRET']; else process.env['NODE_MANAGER_SECRET'] = previous; }
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(header => header === 'Bearer profile-fixture-token-value')).toBe(true);
  });
});
