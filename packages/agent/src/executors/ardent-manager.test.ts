import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { lstat, mkdtemp, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { ARDENT_MANAGEMENT_BODY_LIMIT_BYTES, ardentActionBodyLimit, ardentActionReachesProfile, ardentArtifactMaxBytes, ardentPackageNames, ardentUserUnit, createArdentInstallStage, createArdentRoutes, type OwnerRunner, hermesTrafficConsumersDisabled, installSkill, ownerCommand, packageTreeDigest, promoteArdentPackage, readArdentState, readSkillReceipts, relayBody, SkillInstallRefused, verifiedInstalledArdentPackage, withArdentLifecycle, writeProfileCredential, writeProfileEnv } from './ardent-manager.js';

const dirs: string[] = [];
const servers: Server[] = [];
const originalPackages = process.env['MAGNUS_AGENT_ARDENT_PACKAGES'];
afterEach(async () => {
  vi.unstubAllEnvs();
  if (originalPackages === undefined) delete process.env['MAGNUS_AGENT_ARDENT_PACKAGES']; else process.env['MAGNUS_AGENT_ARDENT_PACKAGES'] = originalPackages;
  for (const server of servers.splice(0)) await new Promise<void>(resolve => server.close(() => resolve()));
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('Ardent package checkpoint rotation', () => {
  const name = '@hivemagnus/ardent';
  async function fixture(prefix: string, version: string) {
    const root = join(prefix, 'node_modules', name);
    await mkdir(join(root, 'dist'), { recursive: true });
    await writeFile(join(root, 'package.json'), JSON.stringify({ name, version }));
    await writeFile(join(root, 'dist/cli.js'), 'export {};\n');
    const staged = { name, version, sha256: createHash('sha256').update(version).digest('hex') };
    await writeFile(join(prefix, 'package-receipt.json'), JSON.stringify({
      schemaVersion: 1, ...staged, packageTreeSha256: await packageTreeDigest(root),
    }));
    return staged;
  }
  async function setup() {
    const home = await mkdtemp(join(tmpdir(), 'magnus-ardent-checkpoints-'));
    dirs.push(home);
    const install = join(home, 'ardent');
    const previous = `${install}.previous`;
    const stage = join(home, 'stage');
    const older = await fixture(previous, '1.0.0');
    const current = await fixture(install, '1.0.1');
    const staged = await fixture(stage, '1.0.2');
    return { home, install, previous, stage, older, current, staged };
  }
  it('keeps earlier checkpoint bytes and ownership across consecutive updates', async () => {
    const { home, install, previous, stage, older, current, staged } = await setup();
    const before = await lstat(previous);
    const receipt = await readFile(join(previous, 'package-receipt.json'));
    expect(await promoteArdentPackage(install, stage, staged)).toEqual({ previousAvailable: true, olderCheckpointRetained: true });
    expect(await verifiedInstalledArdentPackage(install, staged)).toBe(true);
    expect(await verifiedInstalledArdentPackage(previous, current)).toBe(true);
    const [archived] = (await readdir(home)).filter(entry => entry.startsWith('ardent.previous.'));
    expect(archived).toBeDefined();
    const retained = join(home, archived!);
    expect(await verifiedInstalledArdentPackage(retained, older)).toBe(true);
    expect(await readFile(join(retained, 'package-receipt.json'))).toEqual(receipt);
    expect(await lstat(retained)).toMatchObject({ ino: before.ino, uid: before.uid, gid: before.gid, mode: before.mode });
    const next = await fixture(stage, '1.0.3');
    await promoteArdentPackage(install, stage, next);
    expect(await verifiedInstalledArdentPackage(install, next)).toBe(true);
    expect(await verifiedInstalledArdentPackage(previous, staged)).toBe(true);
    expect(await verifiedInstalledArdentPackage(retained, older)).toBe(true);
    expect((await readdir(home)).filter(entry => entry.startsWith('ardent.previous.'))).toHaveLength(2);
  });
  it.each(['missing-active', 'modified-active', 'modified-checkpoint', 'symlink-checkpoint'])('refuses %s without moving either package', async damage => {
    const { home, install, previous, stage, current, staged } = await setup();
    if (damage === 'missing-active') await rm(install, { recursive: true });
    if (damage === 'modified-active') await writeFile(join(install, 'node_modules', name, 'dist/cli.js'), 'changed');
    if (damage === 'modified-checkpoint') await writeFile(join(previous, 'node_modules', name, 'dist/cli.js'), 'changed');
    if (damage === 'symlink-checkpoint') {
      await rename(previous, join(home, 'retained'));
      await symlink(join(home, 'retained'), previous);
    }
    const before = await readdir(home);
    await expect(promoteArdentPackage(install, stage, staged)).rejects.toThrow(/unsafe|cannot be verified/);
    expect(await readdir(home)).toEqual(before);
    expect(await verifiedInstalledArdentPackage(stage, staged)).toBe(true);
    if (damage === 'modified-checkpoint' || damage === 'symlink-checkpoint')
      expect(await verifiedInstalledArdentPackage(install, current)).toBe(true);
  });
  it('restores both checkpoints if a promoted candidate fails final verification', async () => {
    const { home, install, previous, stage, current, older, staged } = await setup();
    await expect(promoteArdentPackage(install, stage, staged, async (from, to) => {
      await rename(from, to);
      if (from === stage) await writeFile(join(to, 'node_modules', name, 'dist/cli.js'), 'changed during promotion');
    })).rejects.toThrow('Installed Ardent package differs');
    expect(await verifiedInstalledArdentPackage(install, current)).toBe(true);
    expect(await verifiedInstalledArdentPackage(previous, older)).toBe(true);
    expect((await readdir(home)).filter(entry => entry.startsWith('ardent.previous.'))).toHaveLength(0);
  });
  it('refuses a concurrent lifecycle action until the first settles', async () => {
    const install = '/opt/example/ardent';
    const held = Promise.withResolvers<void>();
    const first = withArdentLifecycle(install, () => held.promise);
    try {
      await expect(withArdentLifecycle(install, async () => true)).rejects.toThrow('action is in progress');
    } finally { held.resolve(); await first; }
    await expect(withArdentLifecycle(install, async () => true)).resolves.toBe(true);
  });
});

describe('Ardent install staging directory', () => {
  const calls: string[][] = [];
  afterEach(() => { calls.length = 0; });
  // Runs the owner command as the test user and records it.
  const runOwner: OwnerRunner = async (_root, args) => {
    calls.push(args);
    return new Promise<string>((resolve, reject) => execFile(args[0]!, args.slice(1), (error, stdout) => error ? reject(error) : resolve(stdout)));
  };
  async function owner(prefix = '.local/share/ardent') {
    const home = await mkdtemp(join(tmpdir(), 'magnus-ardent-stage-'));
    dirs.push(home);
    return { owner: 'operator', home, root: join(home, '.ardent'), install: join(home, prefix) };
  }
  const mkdirCalls = () => calls.filter(args => args[0] === '/usr/bin/mkdir');

  it('creates the missing parents of the install prefix in a fresh owner home, then the stage', async () => {
    const root = await owner();
    const stage = await createArdentInstallStage(root, runOwner);
    expect(stage.startsWith(join(root.home, '.local/share', '.ardent-install-'))).toBe(true);
    for (const path of [join(root.home, '.local'), join(root.home, '.local/share'), stage]) {
      const info = await lstat(path);
      expect(info.isDirectory() && !info.isSymbolicLink()).toBe(true);
      expect(info.mode & 0o777).toBe(0o700);
    }
    expect(mkdirCalls()).toEqual([
      ['/usr/bin/mkdir', '-m', '700', '--', join(root.home, '.local')],
      ['/usr/bin/mkdir', '-m', '700', '--', join(root.home, '.local/share')],
      ['/usr/bin/mkdir', '-m', '700', '--', stage],
    ]);
    expect(await readdir(join(root.home, '.local/share'))).toEqual([stage.split('/').pop()]);
  });

  it('creates only the stage when the parents exist, and keeps their modes', async () => {
    const root = await owner();
    await mkdir(join(root.home, '.local/share'), { recursive: true, mode: 0o755 });
    const before = await lstat(join(root.home, '.local/share'));
    const stage = await createArdentInstallStage(root, runOwner);
    expect(mkdirCalls()).toEqual([['/usr/bin/mkdir', '-m', '700', '--', stage]]);
    expect((await lstat(join(root.home, '.local/share'))).mode).toBe(before.mode);
  });

  it('fails when the stage already exists instead of reusing it', async () => {
    const root = await owner();
    const planted: string[] = [];
    await expect(createArdentInstallStage(root, async (target, args) => {
      const path = args.at(-1)!;
      if (path.includes('.ardent-install-')) { await mkdir(path, { mode: 0o700 }); planted.push(path); }
      return runOwner(target, args, 10_000);
    })).rejects.toThrow();
    expect(planted).toHaveLength(1);
    expect(mkdirCalls().at(-1)).toEqual(['/usr/bin/mkdir', '-m', '700', '--', planted[0]]);
  });

  it.each(['outside-directory', 'dangling', 'file'])('refuses a parent that is a %s and creates nothing through it', async kind => {
    const root = await owner();
    const outside = await mkdtemp(join(tmpdir(), 'magnus-ardent-outside-'));
    dirs.push(outside);
    if (kind === 'outside-directory') await symlink(outside, join(root.home, '.local'));
    if (kind === 'dangling') await symlink(join(outside, 'missing'), join(root.home, '.local'));
    if (kind === 'file') await writeFile(join(root.home, '.local'), 'not a directory\n');
    await expect(createArdentInstallStage(root, runOwner)).rejects.toThrow('escapes the owner home or is not a directory');
    expect(mkdirCalls()).toEqual([]);
    expect(await readdir(outside)).toEqual([]);
  });

  it('refuses a symbolic link deeper in the prefix that leads out of the home', async () => {
    const root = await owner();
    const outside = await mkdtemp(join(tmpdir(), 'magnus-ardent-outside-'));
    dirs.push(outside);
    await mkdir(join(root.home, '.local'), { mode: 0o700 });
    await symlink(outside, join(root.home, '.local/share'));
    await expect(createArdentInstallStage(root, runOwner)).rejects.toThrow('escapes the owner home');
    expect(await readdir(outside)).toEqual([]);
  });

  it('accepts a parent that links to a directory inside the owner home', async () => {
    const root = await owner();
    await mkdir(join(root.home, 'dotfiles/local'), { recursive: true });
    await symlink(join(root.home, 'dotfiles/local'), join(root.home, '.local'));
    const stage = await createArdentInstallStage(root, runOwner);
    expect((await lstat(join(root.home, 'dotfiles/local/share'))).isDirectory()).toBe(true);
    expect((await lstat(stage)).isDirectory()).toBe(true);
  });

  it('refuses an install prefix whose staging path leaves the owner home before running anything', async () => {
    const root = await owner();
    await expect(createArdentInstallStage({ ...root, install: root.home }, runOwner)).rejects.toThrow('staging path escapes owner home');
    expect(calls).toEqual([]);
  });
});

describe('node-local Ardent inventory and management boundary', () => {
  it('reinstalls a same-version Ardent package when its receipt or installed bytes differ', async () => {
    const install = await mkdtemp(join(tmpdir(), 'magnus-ardent-install-receipt-'));
    dirs.push(install);
    const packageRoot = join(install, 'node_modules/@hivemagnus/ardent');
    await mkdir(join(packageRoot, 'dist'), { recursive: true });
    const files = [
      ['dist/cli.js', 'export const release = 1;\n'],
      ['package.json', '{"name":"@hivemagnus/ardent","version":"0.1.7"}\n'],
    ] as const;
    for (const [name, content] of files) await writeFile(join(packageRoot, name), content);
    const digest = (value: string) => createHash('sha256').update(value).digest('hex');
    const tree = digest(files.map(([name, content]) => name + ' ' + digest(content) + '\n').sort().join(''));
    const staged = { version: '0.1.7', sha256: digest('release-package') };
    await writeFile(join(install, 'package-receipt.json'), JSON.stringify({
      schemaVersion: 1, name: '@hivemagnus/ardent', version: staged.version,
      sha256: staged.sha256, packageTreeSha256: tree,
    }));
    expect(await verifiedInstalledArdentPackage(install, staged)).toBe(true);
    expect(await verifiedInstalledArdentPackage(install, { ...staged, sha256: digest('other-package') })).toBe(false);
    await writeFile(join(packageRoot, 'dist/cli.js'), 'export const release = 2;\n');
    expect(await verifiedInstalledArdentPackage(install, staged)).toBe(false);
  });
  it('runs owner commands in the owner home, not the root-only agent directory', () => {
    vi.stubEnv('npm_config_cache', '/opt/magnus-agent/.npm');
    vi.stubEnv('NPM_CONFIG_CACHE', '/root/.npm');
    vi.stubEnv('NODE_MANAGER_SECRET', 'obviously-fake-owner-environment-secret');
    const root = { owner: 'ardent', home: '/var/lib/ardent', root: '/var/lib/ardent/.ardent', install: '/var/lib/ardent/.local/share/ardent' };
    const command = ownerCommand(root, 1001, ['/usr/bin/node', '-e', 'process.exit(0)'], 10_000);
    expect(command.file).toBe('/usr/sbin/runuser');
    expect(command.args.slice(0, 6)).toEqual(['-u', 'ardent', '--', '/usr/bin/env', 'XDG_RUNTIME_DIR=/run/user/1001', 'DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1001/bus']);
    expect(command.args.slice(6)).toEqual(['/usr/bin/node', '-e', 'process.exit(0)']);
    expect(command.options).toMatchObject({ cwd: '/var/lib/ardent', timeout: 10_000, maxBuffer: 32 * 1024 });
    expect(command.options.env).toMatchObject({ HOME: root.home, USER: root.owner, LOGNAME: root.owner,
      npm_config_cache: '/var/lib/ardent/.npm', NPM_CONFIG_CACHE: '/var/lib/ardent/.npm' });
    expect(command.options.env.NODE_MANAGER_SECRET).toBeUndefined();
  });
  it('permits restart beside Hermes only when all Hermes traffic consumers are explicitly disabled', async () => {
    const home = await mkdtemp(join(tmpdir(), 'magnus-ardent-handover-'));
    dirs.push(home);
    await mkdir(join(home, '.hermes'));
    const config = join(home, '.hermes/config.yaml');
    const env = join(home, '.hermes/.env');
    await writeFile(config, 'telegram:\n  enabled: false\nmattermost:\n  enabled: false\na2a:\n  enabled: false\n');
    await writeFile(env, 'A2A_PORT=\n');
    expect(await hermesTrafficConsumersDisabled(home)).toBe(true);
    await writeFile(env, 'A2A_PORT=9900\n');
    expect(await hermesTrafficConsumersDisabled(home)).toBe(false);
    await writeFile(env, 'A2A_PORT=\n');
    await writeFile(config, 'telegram:\n  enabled: true\nmattermost:\n  enabled: false\na2a:\n  enabled: false\n');
    expect(await hermesTrafficConsumersDisabled(home)).toBe(false);
  });
  it('reports only a staged package bound to the agent release manifest', async () => {
    const home = await mkdtemp(join(tmpdir(), 'magnus-ardent-package-'));
    dirs.push(home);
    const archive = join(home, 'ardent-package.tgz');
    const sidecar = join(home, 'ardent-package.json');
    const digest = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
    const packageBytes = 'package fixture';
    const details = JSON.stringify({ name: '@hivemagnus/ardent', version: '0.1.0', sha256: digest(packageBytes) });
    await writeFile(archive, packageBytes);
    await writeFile(sidecar, details);
    await writeFile(join(home, 'component-manifest.json'), JSON.stringify({ component: 'agent', files: [
      { path: 'ardent-package.tgz', sha256: digest(packageBytes) }, { path: 'ardent-package.json', sha256: digest(details) },
    ] }));
    const previous = process.env['ARDENT_STAGED_PACKAGE'];
    process.env['ARDENT_STAGED_PACKAGE'] = archive;
    try {
      const target = { owner: 'fixture', home, root: join(home, '.ardent'), install: join(home, '.local/share/ardent') };
      const valid = await readArdentState(target) as { stagedPackage: { version: string } | null; stagedPackageError: string | null };
      expect(valid.stagedPackage?.version).toBe('0.1.0');
      expect(valid.stagedPackageError).toBeNull();
      await writeFile(archive, 'tampered');
      const tampered = await readArdentState(target) as { stagedPackage: unknown; stagedPackageError: string | null };
      expect(tampered.stagedPackage).toBeNull();
      expect(tampered.stagedPackageError).toMatch(/differs/);
    } finally {
      if (previous === undefined) delete process.env['ARDENT_STAGED_PACKAGE']; else process.env['ARDENT_STAGED_PACKAGE'] = previous;
    }
  });
  it('recognizes profiles that ardent init creates and refuses another product on the port', async () => {
    let product = 'Ardent';
    const server = createServer((request, response) => {
      response.setHeader('Content-Type', 'application/json');
      if (request.url === '/api/v1/profile' && request.headers.authorization === 'Bearer private-fixture-token') response.end(JSON.stringify({ profile: 'example', name: 'example', product }));
      else response.writeHead(404).end('{}');
    });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Fixture listener absent');
    const home = await mkdtemp(join(tmpdir(), 'magnus-ardent-product-'));
    dirs.push(home);
    const profile = join(home, '.ardent/profiles/example');
    await mkdir(profile, { recursive: true });
    await writeFile(join(profile, 'config.yaml'), `schema_version: 1\nprofile: example\nname: Example\nexecution:\n  backend: llamacpp\napi:\n  host: 127.0.0.1\n  port: ${address.port}\n  token_env: ARDENT_API_TOKEN\na2a:\n  enabled: false\n`);
    await writeFile(join(profile, '.env'), 'ARDENT_API_TOKEN=private-fixture-token\n', { mode: 0o600 });
    const target = { owner: 'fixture', home, root: join(home, '.ardent'), install: join(home, '.local/share/ardent') };
    const running = async () => ((await readArdentState(target)) as { profiles: { running: boolean }[] }).profiles[0]?.running;
    expect(await running()).toBe(true);
    product = 'Magnus Ardent';
    expect(await running()).toBe(true);
    product = 'Another Service';
    expect(await running()).toBe(false);
  });
  it('proves profile identity with its private token and proxies only bounded reads', async () => {
    const requests: string[] = [];
    const artifactId = 'a'.repeat(64);
    const server = createServer((request, response) => {
      requests.push(request.url ?? '');
      if (request.headers.authorization !== 'Bearer private-fixture-token') { response.writeHead(401).end('{}'); return; }
      response.setHeader('Content-Type', 'application/json');
      if (request.url === '/api/v1/profile') response.end(JSON.stringify({ profile: 'example', product: 'Magnus Ardent' }));
      else if (request.url === '/api/v1/status') response.end(JSON.stringify({ profile: 'example', backend: 'llamacpp', tasks: 1 }));
      else if (request.url === `/api/v1/artifacts/${artifactId}`) response.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(Buffer.from([0, 1, 2, 255]));
      else if (request.url === '/api/v1/config/validate' && request.method === 'POST') response.end(JSON.stringify({ valid: true }));
      else if (request.url === '/api/v1/tasks' && request.method === 'POST') response.writeHead(202).end(JSON.stringify({ task_id: '00000000-0000-4000-8000-000000000001', state: 'queued' }));
      else response.writeHead(404).end('{}');
    });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Fixture listener absent');
    const home = await mkdtemp(join(tmpdir(), 'magnus-ardent-node-'));
    dirs.push(home);
    const root = join(home, '.ardent');
    const install = join(home, '.local/share/ardent');
    const profile = join(root, 'profiles/example');
    await mkdir(profile, { recursive: true });
    await mkdir(join(install, 'node_modules/@hivemagnus/ardent'), { recursive: true });
    await writeFile(join(install, 'node_modules/@hivemagnus/ardent/package.json'), JSON.stringify({ name: '@hivemagnus/ardent', version: '0.1.0' }));
    await writeFile(join(profile, 'config.yaml'), `schema_version: 1\nprofile: example\nname: Example\nexecution:\n  backend: llamacpp\napi:\n  host: 127.0.0.1\n  port: ${address.port}\n  token_env: ARDENT_API_TOKEN\na2a:\n  enabled: false\nchannels:\n  telegram:\n    enabled: false\n  mattermost:\n    enabled: false\n`);
    await writeFile(join(profile, '.env'), 'ARDENT_API_TOKEN=private-fixture-token\n', { mode: 0o600 });
    const target = { owner: 'fixture', home, root, install };
    const state = await readArdentState(target) as { installed: boolean; version: string; profiles: { id: string; running: boolean }[] };
    expect(state.installed).toBe(true);
    expect(state.version).toBe('0.1.0');
    // An older runtime without the 3.2.0 status fields offers none of the new capabilities.
    expect(state.profiles).toEqual([expect.objectContaining({ id: 'example', running: true, version: '0.1.0',
      capabilities: { recovery: 0, lineage: 0, artifact_transfer: 1 } })]);
    const routes = createArdentRoutes(async () => target);
    const status = await routes.request('/profiles/example/api/status');
    expect(status.status).toBe(200);
    expect(await status.json()).toEqual({ profile: 'example', backend: 'llamacpp', tasks: 1 });
    const artifact = await routes.request(`/profiles/example/api/artifacts/${artifactId}`);
    expect(artifact.status).toBe(200);
    expect(artifact.headers.get('content-type')).toBe('application/octet-stream');
    expect(Buffer.from(await artifact.arrayBuffer())).toEqual(Buffer.from([0, 1, 2, 255]));
    expect((await routes.request('/profiles/example/api/artifacts/../../config')).status).not.toBe(200);
    expect((await routes.request('/profiles/example/api/memory/search')).status).toBe(404);
    expect((await routes.request('/profiles/../api/status')).status).not.toBe(200);
    const validated = await routes.request('/action', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ profile: 'example', action: 'config-validate', body: { text: 'schema_version: 1' } }) });
    expect(validated.status).toBe(200);
    expect(await validated.json()).toEqual({ valid: true });
    expect((await routes.request('/action', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ profile: 'example', action: 'channel-test', target: '../private' }) })).status).toBe(400);
    // Ardent has no Hermes profile importer; the action was removed rather than left to fail at run time.
    expect((await routes.request('/action', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ profile: 'example', action: 'profile-import-hermes', body: { apply: false } }) })).status).toBe(400);
    const admission = await routes.request('/action', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ profile: 'example', action: 'task-submit', body: { prompt: 'Test', idempotency_key: '00000000-0000-4000-8000-000000000002' } }) });
    expect(admission.status).toBe(200);
    expect(await admission.json()).toEqual({ task_id: '00000000-0000-4000-8000-000000000001', state: 'queued' });
    expect(requests).toEqual(['/api/v1/profile', '/api/v1/status', '/api/v1/profile', '/api/v1/status', '/api/v1/profile', `/api/v1/artifacts/${artifactId}`, '/api/v1/profile', '/api/v1/config/validate', '/api/v1/profile', '/api/v1/tasks']);
  });
});

describe('accepted Ardent package names', () => {
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  async function installFixture(name: string) {
    const home = await mkdtemp(join(tmpdir(), 'magnus-ardent-names-'));
    dirs.push(home);
    const install = join(home, '.local/share/ardent');
    const packageRoot = join(install, 'node_modules', ...name.split('/'));
    await mkdir(join(packageRoot, 'dist'), { recursive: true });
    const files = [['dist/cli.js', 'export {};\n'], ['package.json', JSON.stringify({ name, version: '0.1.9' })]] as const;
    for (const [file, content] of files) await writeFile(join(packageRoot, file), content);
    const tree = digest(files.map(([file, content]) => file + ' ' + digest(content) + '\n').sort().join(''));
    const staged = { version: '0.1.9', sha256: digest('legacy-package') };
    await writeFile(join(install, 'package-receipt.json'), JSON.stringify({ schemaVersion: 1, name, ...staged, packageTreeSha256: tree }));
    return { home, install, staged, target: { owner: 'fixture', home, root: join(home, '.ardent'), install } };
  }

  it('defaults to the public package and validates the configured list', () => {
    expect(ardentPackageNames(undefined)).toEqual(['@hivemagnus/ardent']);
    expect(ardentPackageNames('')).toEqual(['@hivemagnus/ardent']);
    expect(ardentPackageNames(' @hivemagnus/ardent , @legacy-scope/ardent,@legacy-scope/ardent ')).toEqual(['@hivemagnus/ardent', '@legacy-scope/ardent']);
    for (const invalid of ['ardent', '@scope/../x', '@Scope/ardent', '@scope/ardent/extra', ',', '@scope/ar dent'])
      expect(() => ardentPackageNames(invalid), invalid).toThrow(/MAGNUS_AGENT_ARDENT_PACKAGES/);
  });

  it('ignores an installed legacy package unless its name is accepted', async () => {
    const { install, staged, target } = await installFixture('@legacy-scope/ardent');
    delete process.env['MAGNUS_AGENT_ARDENT_PACKAGES'];
    expect((await readArdentState(target) as { installed: boolean }).installed).toBe(false);
    expect(await verifiedInstalledArdentPackage(install, staged)).toBe(false);
    process.env['MAGNUS_AGENT_ARDENT_PACKAGES'] = '@hivemagnus/ardent,@legacy-scope/ardent';
    const state = await readArdentState(target) as { installed: boolean; version: string; packageName: string };
    // No extension bundle beside the package: none retained, and no error.
    expect(state).toMatchObject({ installed: true, version: '0.1.9', packageName: '@legacy-scope/ardent', extensions: [], extensionsError: null });
    expect(await verifiedInstalledArdentPackage(install, staged)).toBe(true);
    expect(await verifiedInstalledArdentPackage(install, { ...staged, name: '@legacy-scope/ardent' })).toBe(true);
    expect(await verifiedInstalledArdentPackage(install, { ...staged, name: '@hivemagnus/ardent' })).toBe(false);
    expect(ardentUserUnit(target, 'example', '@legacy-scope/ardent')).toContain(join(install, 'node_modules/@legacy-scope/ardent/dist/cli.js'));
    expect(ardentUserUnit(target, 'example')).toContain(join(install, 'node_modules/@hivemagnus/ardent/dist/cli.js'));
  });

  it('accepts a legacy staged sidecar only for an accepted package name', async () => {
    const home = await mkdtemp(join(tmpdir(), 'magnus-ardent-legacy-stage-'));
    dirs.push(home);
    const archive = join(home, 'ardent-package.tgz');
    const packageBytes = 'legacy package fixture';
    // Older release builders wrote exactly this sidecar shape.
    const details = JSON.stringify({ name: '@legacy-scope/ardent', version: '0.1.5', sha256: digest(packageBytes) }) + '\n';
    await writeFile(archive, packageBytes);
    await writeFile(join(home, 'ardent-package.json'), details);
    await writeFile(join(home, 'component-manifest.json'), JSON.stringify({ component: 'agent', files: [
      { path: 'ardent-package.tgz', sha256: digest(packageBytes) }, { path: 'ardent-package.json', sha256: digest(details) },
    ] }));
    const previous = process.env['ARDENT_STAGED_PACKAGE'];
    process.env['ARDENT_STAGED_PACKAGE'] = archive;
    try {
      const target = { owner: 'fixture', home, root: join(home, '.ardent'), install: join(home, '.local/share/ardent') };
      const rejected = await readArdentState(target) as { stagedPackage: unknown; stagedPackageError: string | null };
      expect(rejected.stagedPackage).toBeNull();
      expect(rejected.stagedPackageError).toMatch(/not accepted/);
      process.env['MAGNUS_AGENT_ARDENT_PACKAGES'] = '@hivemagnus/ardent,@legacy-scope/ardent';
      const accepted = await readArdentState(target) as { stagedPackage: { name: string; version: string } | null };
      expect(accepted.stagedPackage).toMatchObject({ name: '@legacy-scope/ardent', version: '0.1.5' });
    } finally {
      if (previous === undefined) delete process.env['ARDENT_STAGED_PACKAGE']; else process.env['ARDENT_STAGED_PACKAGE'] = previous;
    }
  });

  it('reports profile channels with keys beyond the built-in adapters', async () => {
    const { home, target } = await installFixture('@hivemagnus/ardent');
    const profile = join(home, '.ardent/profiles/example');
    await mkdir(profile, { recursive: true });
    await writeFile(join(profile, 'config.yaml'), 'schema_version: 1\nprofile: example\nname: Example\nexecution:\n  backend: codex\napi:\n  host: 127.0.0.1\n  port: 9\n  token_env: ARDENT_API_TOKEN\na2a:\n  enabled: false\nchannels:\n  telegram:\n    enabled: true\n  legacy-chat:\n    enabled: false\n    url: https://chat.example.com\n');
    await writeFile(join(profile, '.env'), 'ARDENT_API_TOKEN=fixture-token\n', { mode: 0o600 });
    const state = await readArdentState(target) as { profiles: Array<{ id: string; channels: Record<string, boolean>; error: string | null }> };
    expect(state.profiles).toEqual([expect.objectContaining({ id: 'example', error: null, channels: { telegram: true, 'legacy-chat': false } })]);
  });
});

describe('Ardent Studio bridge', () => {
  const taskId = '00000000-0000-4000-8000-0000000000aa';
  async function fixtureProfile(handler: (request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => void,
    authorized: (header: string | undefined) => boolean = header => header === 'Bearer private-fixture-token') {
    const requests: Array<{ url: string; method: string; body: string; lastEventId?: string; authorization?: string }> = [];
    const server = createServer((request, response) => {
      let body = '';
      request.on('data', chunk => { body += String(chunk); });
      request.on('end', () => {
        requests.push({ url: request.url ?? '', method: request.method ?? '', body,
          ...(typeof request.headers['last-event-id'] === 'string' ? { lastEventId: request.headers['last-event-id'] } : {}),
          ...(request.headers.authorization !== undefined ? { authorization: request.headers.authorization } : {}) });
        if (!authorized(request.headers.authorization)) { response.writeHead(401).end('{}'); return; }
        if (request.url === '/api/v1/profile') { response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ profile: 'example', product: 'Magnus Ardent' })); return; }
        handler(request, response);
      });
    });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Fixture listener absent');
    const home = await mkdtemp(join(tmpdir(), 'magnus-ardent-studio-'));
    dirs.push(home);
    const root = join(home, '.ardent');
    const profile = join(root, 'profiles/example');
    await mkdir(profile, { recursive: true });
    await writeFile(join(profile, 'config.yaml'), `schema_version: 1\nprofile: example\nname: Example\nexecution:\n  backend: llamacpp\napi:\n  host: 127.0.0.1\n  port: ${address.port}\n  token_env: ARDENT_API_TOKEN\na2a:\n  enabled: false\n`);
    await writeFile(join(profile, '.env'), 'ARDENT_API_TOKEN=private-fixture-token\n', { mode: 0o600 });
    const target = { owner: 'fixture', home, root, install: join(home, '.local/share/ardent') };
    return { routes: createArdentRoutes(async () => target), requests, target, profile };
  }
  const action = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  it('answers a finished action failure as settled and keeps an unanswered request uncertain', async () => {
    const { routes } = await fixtureProfile((request, response) => {
      if (request.url === '/api/v1/sessions') { response.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'database is locked' })); return; }
      // The request reached Ardent, which closed the connection without an answer.
      if (request.url === '/api/v1/memory/search') { request.socket.destroy(); return; }
      response.writeHead(404).end('{}');
    });
    const failed = await routes.request('/action', action({ profile: 'example', action: 'session-open', body: { key: 'studio:p1' } }));
    // A 4xx is signed as a completed operation by the managed boundary, so the command owner settles.
    expect(failed.status).toBe(424);
    expect(await failed.json()).toEqual({ success: false, error: { code: 'ARDENT_ACTION_FAILED', message: 'Ardent answered session-open with HTTP 500: database is locked' } });
    const lost = await routes.request('/action', action({ profile: 'example', action: 'memory-search', body: { query: 'notes' } }));
    expect(lost.status).toBe(503);
    expect(await lost.json()).toEqual({ error: 'Ardent did not answer the memory-search request completely' });
    // A failure the handler finished with (here: not running as root) settles too.
    const service = await routes.request('/action', action({ profile: 'example', action: 'service-start' }));
    expect(service.status).toBe(process.getuid?.() === 0 ? service.status : 422);
    if (process.getuid?.() !== 0) expect(await service.json()).toEqual({ success: false, error: { code: 'ARDENT_ACTION_FAILED', message: 'Ardent service management requires a root node manager' } });
  });

  it('keeps context adoption failures uncertain for its own journal', async () => {
    const { routes } = await fixtureProfile((_request, response) => { response.writeHead(404).end('{}'); });
    const body = { profile: 'example', action: 'context-stage', body: {} };
    // Without a managed claim the step is refused before it starts, which is still answered as before.
    expect((await routes.request('/action', action(body))).status).toBe(409);
  });

  it('reports the studio capability with its inventory', async () => {
    const home = await mkdtemp(join(tmpdir(), 'magnus-ardent-capability-'));
    dirs.push(home);
    const state = await readArdentState({ owner: 'fixture', home, root: join(home, '.ardent'), install: join(home, 'install') }) as { capabilities?: { studio?: number } };
    expect(state.capabilities).toEqual({ studio: 7, recovery: 1, lineage: 1, artifact_transfer: 2, task_filters: 1 });
  });

  it('relays only the Lucent operator reads, with their own bounded queries', async () => {
    const id = '00000000-0000-4000-8000-0000000000ab';
    const { routes, requests } = await fixtureProfile((request, response) => {
      response.setHeader('Content-Type', 'application/json');
      if (request.url?.startsWith('/api/v1/plugins/lucent/')) response.end(JSON.stringify({ schema: 'lucent/1' }));
      else response.writeHead(404).end('{}');
    });
    for (const path of ['plugins/lucent/status', `plugins/lucent/runs/${id}?after=4`, 'plugins/lucent/beliefs?owner=management&scope=source-packets&model=local%20model&status=testing&limit=20',
      `plugins/lucent/beliefs/${id}`, 'plugins/lucent/strategies', 'plugins/lucent/reviews?status=pending', 'plugins/lucent/discrepancies?kind=repeated_failure&family=source-packets&limit=50',
      'plugins/lucent/fidelity?limit=10', 'plugins/lucent/study-requests', `plugins/lucent/projections/${id}`])
      expect((await routes.request(`/profiles/example/api/${path}`)).status, path).toBe(200);
    expect(requests.filter(item => item.url.startsWith('/api/v1/plugins/')).map(item => [item.method, item.url])).toEqual([
      ['GET', '/api/v1/plugins/lucent/status'], ['GET', `/api/v1/plugins/lucent/runs/${id}?after=4`],
      ['GET', '/api/v1/plugins/lucent/beliefs?owner=management&scope=source-packets&model=local+model&status=testing&limit=20'],
      ['GET', `/api/v1/plugins/lucent/beliefs/${id}`], ['GET', '/api/v1/plugins/lucent/strategies'], ['GET', '/api/v1/plugins/lucent/reviews?status=pending'],
      ['GET', '/api/v1/plugins/lucent/discrepancies?family=source-packets&kind=repeated_failure&limit=50'], ['GET', '/api/v1/plugins/lucent/fidelity?limit=10'],
      ['GET', '/api/v1/plugins/lucent/study-requests'], ['GET', `/api/v1/plugins/lucent/projections/${id}`],
    ]);
    // Only Lucent's own parameters pass, and never another plugin or the projection retry.
    expect(requests.at(-1)?.url).toBe(`/api/v1/plugins/lucent/projections/${id}`);
    for (const path of ['plugins/lucent/projections/retry', 'plugins/other/status', 'plugins/lucent/mode', 'plugins/lucent/runs/x', 'plugins/lucent/feedback'])
      expect((await routes.request(`/profiles/example/api/${path}`)).status, path).toBe(404);
    for (const path of ['plugins/lucent/beliefs?status=certain', 'plugins/lucent/reviews?status=open', `plugins/lucent/runs/${id}?after=x`, 'plugins/lucent/beliefs?limit=5000', 'plugins/lucent/discrepancies?kind=anything'])
      expect((await routes.request(`/profiles/example/api/${path}`)).status, path).toBe(400);
    const ignored = await routes.request('/profiles/example/api/plugins/lucent/status?kind=x');
    expect(ignored.status).toBe(200);
    expect(requests.at(-1)?.url).toBe('/api/v1/plugins/lucent/status');
  });

  it('runs the Lucent operator actions on their fixed routes and reports Lucent refusals with their reason', async () => {
    const id = '00000000-0000-4000-8000-0000000000ab';
    const { routes, requests } = await fixtureProfile((request, response) => {
      response.setHeader('Content-Type', 'application/json');
      if (request.url === `/api/v1/plugins/lucent/reviews/${id}`) response.writeHead(409).end(JSON.stringify({ error: 'Review is already decided' }));
      else if (request.url?.startsWith('/api/v1/plugins/lucent/')) response.end(JSON.stringify({ ok: true }));
      else response.writeHead(404).end('{}');
    });
    const calls = [
      { action: 'lucent-mode', body: { mode: 'advise' } },
      { action: 'lucent-rollback', body: { revision: id } },
      { action: 'lucent-challenge', body: { task: id, revision: id } },
      { action: 'lucent-strategy', body: { text: 'Check the effective date of every source.', scope: 'source-packets' } },
      { action: 'lucent-feedback', body: { task: id, correct: false, note: 'Wrong source' } },
    ];
    for (const call of calls) expect((await routes.request('/action', action({ profile: 'example', ...call }))).status, call.action).toBe(200);
    const refused = await routes.request('/action', action({ profile: 'example', action: 'lucent-review', target: id, body: { decision: 'approve', note: 'ok' } }));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ success: false, error: { code: 'CONFLICT', message: 'Review is already decided' } });
    expect(requests.filter(item => item.url.startsWith('/api/v1/plugins/')).map(item => [item.method, item.url, JSON.parse(item.body)])).toEqual([
      ['PUT', '/api/v1/plugins/lucent/mode', { mode: 'advise' }],
      ['POST', '/api/v1/plugins/lucent/rollback', { revision: id }],
      ['POST', '/api/v1/plugins/lucent/challenges', { task: id, revision: id }],
      ['POST', '/api/v1/plugins/lucent/strategies', { text: 'Check the effective date of every source.', scope: 'source-packets' }],
      ['POST', '/api/v1/plugins/lucent/feedback', { task: id, correct: false, note: 'Wrong source' }],
      ['POST', `/api/v1/plugins/lucent/reviews/${id}`, { decision: 'approve', note: 'ok' }],
    ]);
    const count = requests.length;
    for (const bad of [
      { action: 'lucent-mode', body: { mode: 'everything' } },
      { action: 'lucent-review', target: 'retry', body: { decision: 'approve' } },
      { action: 'lucent-review', body: { decision: 'approve' } },
      { action: 'lucent-rollback', target: id, body: { revision: id } },
      { action: 'lucent-strategy', body: { text: 'x', scope: 'source-packets', origin: 'operator' } },
      { action: 'lucent-challenge', body: { task: id, revision: id, extra: true } },
      { action: 'lucent-feedback', body: { task: id, correct: 'yes' } },
    ]) expect((await routes.request('/action', action({ profile: 'example', ...bad }))).status, JSON.stringify(bad)).toBe(400);
    expect(requests.length).toBe(count);
  });

  it('opens sessions and submits session-bound tasks with bounded input', async () => {
    const { routes, requests } = await fixtureProfile((request, response) => {
      response.setHeader('Content-Type', 'application/json');
      if (request.url === '/api/v1/sessions') response.end(JSON.stringify({ id: taskId, caller: 'management', context: 'direct', key: 'studio:p1', created_ms: 1, updated_ms: 1 }));
      else if (request.url === '/api/v1/tasks') response.writeHead(202).end(JSON.stringify({ task_id: taskId, state: 'queued' }));
      else response.writeHead(404).end('{}');
    });
    const opened = await routes.request('/action', action({ profile: 'example', action: 'session-open', body: { key: 'studio:p1' } }));
    expect(opened.status).toBe(200);
    expect(await opened.json()).toMatchObject({ id: taskId, key: 'studio:p1' });
    expect((await routes.request('/action', action({ profile: 'example', action: 'session-open', body: { key: '' } }))).status).toBe(400);
    expect((await routes.request('/action', action({ profile: 'example', action: 'session-open', body: { key: 'k', extra: 1 } }))).status).toBe(400);
    const submitted = await routes.request('/action', action({ profile: 'example', action: 'task-submit',
      body: { prompt: 'x'.repeat(16000), idempotency_key: '00000000-0000-4000-8000-000000000002', session_id: taskId } }));
    expect(submitted.status).toBe(200);
    expect((await routes.request('/action', action({ profile: 'example', action: 'task-submit',
      body: { prompt: 'x'.repeat(16001), idempotency_key: '00000000-0000-4000-8000-000000000003' } }))).status).toBe(400);
    expect((await routes.request('/action', action({ profile: 'example', action: 'task-submit',
      body: { prompt: 'Test', idempotency_key: '00000000-0000-4000-8000-000000000003', session_id: 'not-a-session' } }))).status).toBe(400);
    expect(requests.filter(item => item.url !== '/api/v1/profile').map(item => [item.method, item.url, JSON.parse(item.body)])).toEqual([
      ['POST', '/api/v1/sessions', { key: 'studio:p1' }],
      ['POST', '/api/v1/tasks', { prompt: 'x'.repeat(16000), idempotency_key: '00000000-0000-4000-8000-000000000002', session_id: taskId }],
    ]);
  });

  it('relays task stream events as they arrive, with the resume cursor', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { routes, requests } = await fixtureProfile((request, response) => {
      if (request.url?.startsWith(`/api/v1/tasks/${taskId}/stream`)) {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        response.write('event: task.delta\ndata: {"step":1,"text":"Hel"}\n\n');
        void gate.then(() => response.end('event: task.done\ndata: {"state":"completed"}\n\n'));
        return;
      }
      response.writeHead(404).end('{}');
    });
    const response = await routes.request(`/profiles/example/api/tasks/${taskId}/stream?after=7`, { headers: { 'Last-Event-ID': '9' } });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    expect(response.headers.get('x-accel-buffering')).toBe('no');
    const reader = response.body!.getReader();
    const first = await reader.read();
    // The first event is readable while the upstream is still open: nothing waits for the end.
    expect(new TextDecoder().decode(first.value)).toContain('"text":"Hel"');
    release();
    let rest = '';
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) rest += new TextDecoder().decode(chunk.value);
    expect(rest).toContain('task.done');
    expect(requests.at(-1)).toMatchObject({ url: `/api/v1/tasks/${taskId}/stream?after=7`, lastEventId: '9' });
    expect((await routes.request(`/profiles/example/api/tasks/${taskId}/stream?after=x`)).status).toBe(400);
  });

  it('streams artifacts above 2 MiB and refuses ones above the configured cap', async () => {
    const artifactId = 'b'.repeat(64);
    const size = 3 * 1024 * 1024;
    const { routes } = await fixtureProfile((request, response) => {
      if (request.url === `/api/v1/artifacts/${artifactId}`) {
        response.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        const chunk = Buffer.alloc(256 * 1024, 7);
        for (let sent = 0; sent < size; sent += chunk.length) response.write(chunk);
        response.end();
        return;
      }
      response.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { code: 'NOT_FOUND' } }));
    });
    const previous = process.env['MAGNUS_AGENT_ARDENT_ARTIFACT_MAX_BYTES'];
    try {
      delete process.env['MAGNUS_AGENT_ARDENT_ARTIFACT_MAX_BYTES'];
      const artifact = await routes.request(`/profiles/example/api/artifacts/${artifactId}`);
      expect(artifact.status).toBe(200);
      expect(artifact.headers.get('content-type')).toBe('application/octet-stream');
      expect((await artifact.arrayBuffer()).byteLength).toBe(size);
      const missing = await routes.request(`/profiles/example/api/artifacts/${'c'.repeat(64)}`);
      expect(missing.status).toBe(404);
      process.env['MAGNUS_AGENT_ARDENT_ARTIFACT_MAX_BYTES'] = String(1024 * 1024);
      const capped = await routes.request(`/profiles/example/api/artifacts/${artifactId}`);
      await expect(capped.arrayBuffer()).rejects.toThrow();
    } finally {
      if (previous === undefined) delete process.env['MAGNUS_AGENT_ARDENT_ARTIFACT_MAX_BYTES']; else process.env['MAGNUS_AGENT_ARDENT_ARTIFACT_MAX_BYTES'] = previous;
    }
  });

  const mission = { id: 'project-1:brief', revision: 1, parent_task: null, constraints: [], allowed_actions: ['analyze', 'create_artifact'],
    resources: ['tool:artifact_write', 'project:p1'], deadline: 4_102_444_800, acceptance_criteria: ['A brief exists'], expected_artifacts: ['brief.md'] };
  const missionBody = { session_id: taskId, objective: 'Write the brief', mission, context_items: [{ title: 'Notes', text: 'Fixture context' }],
    labels: { 'studio.project': 'p1' }, idempotency_key: 'mission:project-1:brief:1' };

  it('asks Ardent to reload the HiveMem credential and passes an older Ardent\'s 404 through', async () => {
    let supported = true;
    const { routes, requests } = await fixtureProfile((request, response) => {
      response.setHeader('Content-Type', 'application/json');
      if (supported && request.method === 'POST' && request.url === '/api/v1/memory/credential/reload') response.end(JSON.stringify({ reloaded: true, token_env: 'ARDENT_HIVEMEM_TOKEN', changed: true }));
      else response.writeHead(404).end(JSON.stringify({ error: 'Not found' }));
    });
    const reloaded = await routes.request('/action', action({ profile: 'example', action: 'hivemem-credential-reload' }));
    expect(reloaded.status).toBe(200);
    expect(await reloaded.json()).toEqual({ reloaded: true, token_env: 'ARDENT_HIVEMEM_TOKEN', changed: true });
    expect(requests.find(item => item.url === '/api/v1/memory/credential/reload')?.body).toBe('{}');
    // The token never travels with the request; a body is refused.
    expect((await routes.request('/action', action({ profile: 'example', action: 'hivemem-credential-reload', body: { token: 'a.b.c' } }))).status).toBe(400);
    supported = false;
    expect((await routes.request('/action', action({ profile: 'example', action: 'hivemem-credential-reload' }))).status).toBe(404);
  });

  it('reads metrics as OpenMetrics text and passes task list filters and the cursor only to the task list', async () => {
    const { routes, requests } = await fixtureProfile((request, response) => {
      if (request.url === '/api/v1/metrics') {
        response.setHeader('Content-Type', 'application/openmetrics-text; version=1.0.0; charset=utf-8');
        response.end('# TYPE ardent_tasks gauge\nardent_tasks{state="running"} 1\n# EOF\n');
        return;
      }
      response.setHeader('Content-Type', 'application/json');
      if (request.url?.startsWith('/api/v1/tasks')) response.end(JSON.stringify({ tasks: [], next: 'WzEsImEiXQ' }));
      else if (request.url?.startsWith('/api/v1/sessions')) response.end(JSON.stringify({ sessions: [] }));
      else response.writeHead(404).end('{}');
    });
    const metrics = await routes.request('/profiles/example/api/metrics');
    expect(metrics.status).toBe(200);
    expect(metrics.headers.get('content-type')).toBe('application/openmetrics-text; version=1.0.0; charset=utf-8');
    expect(await metrics.text()).toContain('# EOF');
    const filtered = await routes.request('/profiles/example/api/tasks?state=running,queued&context=peer&caller=telegram:bot:42&since=1700000000000&until=2026-11-26T00:00:00Z&after=WzEsImEiXQ&limit=10');
    expect(filtered.status).toBe(200);
    expect(await filtered.json()).toEqual({ tasks: [], next: 'WzEsImEiXQ' });
    expect((await routes.request('/profiles/example/api/tasks?context=scheduled')).status).toBe(200);
    // Bad values are refused before Ardent sees them; on other reads the task filters are not passed on.
    expect((await routes.request('/profiles/example/api/tasks?state=Running')).status).toBe(400);
    expect((await routes.request('/profiles/example/api/tasks?since=yesterday')).status).toBe(400);
    expect((await routes.request('/profiles/example/api/tasks?caller=a%20b')).status).toBe(400);
    expect((await routes.request('/profiles/example/api/sessions?state=running&caller=x')).status).toBe(200);
    expect((await routes.request('/profiles/example/api/sessions?context=scheduled')).status).toBe(400);
    expect(requests.filter(item => item.url !== '/api/v1/profile').map(item => item.url)).toEqual([
      '/api/v1/metrics',
      '/api/v1/tasks?after=WzEsImEiXQ&limit=10&context=peer&state=running%2Cqueued&caller=telegram%3Abot%3A42&since=1700000000000&until=2026-11-26T00%3A00%3A00Z',
      '/api/v1/tasks?context=scheduled', '/api/v1/sessions',
    ]);
    // Every request to the profile carries the Bearer scheme Ardent 3.4.0 requires.
    expect(requests.every(item => item.authorization === 'Bearer private-fixture-token')).toBe(true);
  });

  it('asks Ardent to reload the A2A peer credentials with a bounded overlap', async () => {
    let supported = true;
    const { routes, requests } = await fixtureProfile((request, response) => {
      response.setHeader('Content-Type', 'application/json');
      if (supported && request.method === 'POST' && request.url === '/api/v1/credentials/peers/reload')
        response.end(JSON.stringify({ reloaded: true, peers: 2, changed: ['peer-a'], service_environment: [], previous_valid_until: '2026-11-26T12:05:00.000Z' }));
      else response.writeHead(404).end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Not found' } }));
    });
    const run = async (body?: unknown) => routes.request('/action', action({ profile: 'example', action: 'peer-credential-reload', ...(body === undefined ? {} : { body }) }));
    const reloaded = await run({ overlap_seconds: 60 });
    expect(reloaded.status).toBe(200);
    expect(await reloaded.json()).toMatchObject({ reloaded: true, changed: ['peer-a'] });
    expect(requests.find(item => item.url === '/api/v1/credentials/peers/reload')?.body).toBe('{"overlap_seconds":60}');
    expect((await run({ overlap_seconds: 3601 })).status).toBe(400);
    expect((await run({ token: 'fixture' })).status).toBe(400);
    supported = false;
    expect((await run()).status).toBe(404);
  });

  it('rotates the management token, switching Ardent with the token in use, and writes the old one back when Ardent refuses', async () => {
    vi.spyOn(process, 'getuid').mockReturnValue(0);
    try {
      let current = 'private-fixture-token';
      let refuse = false;
      let previous: string | undefined;
      const { routes, requests, profile } = await fixtureProfile((request, response) => {
        response.setHeader('Content-Type', 'application/json');
        if (request.method !== 'POST' || request.url !== '/api/v1/credentials/management/reload') { response.writeHead(404).end('{}'); return; }
        if (refuse) { response.writeHead(409).end(JSON.stringify({ error: { code: 'CONFLICT', message: 'ARDENT_API_TOKEN is set by the service environment' } })); return; }
        // Like Ardent: re-read the profile environment file, keep the replaced token for the overlap.
        void readFile(join(profile, '.env'), 'utf8').then(text => {
          const next = /^ARDENT_API_TOKEN=(.*)$/m.exec(text)?.[1] ?? '';
          previous = current; current = next;
          response.end(JSON.stringify({ reloaded: true, token_env: 'ARDENT_API_TOKEN', changed: true, previous_valid_until: '2026-11-26T12:05:00.000Z' }));
        });
      }, header => header === `Bearer ${current}` || (previous !== undefined && header === `Bearer ${previous}`));
      const rotated = await routes.request('/action', action({ profile: 'example', action: 'management-credential-rotate', body: { overlap_seconds: 300 } }));
      expect(rotated.status).toBe(200);
      const answer = await rotated.text();
      expect(JSON.parse(answer)).toEqual({ profile: 'example', tokenEnv: 'ARDENT_API_TOKEN', rotated: true, changed: true, previousValidUntil: '2026-11-26T12:05:00.000Z' });
      const env = await readFile(join(profile, '.env'), 'utf8');
      const written = /^ARDENT_API_TOKEN=(.*)$/m.exec(env)?.[1] ?? '';
      expect(written).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(written).toBe(current);
      expect(answer).not.toContain(written);
      expect((await lstat(join(profile, '.env'))).mode & 0o777).toBe(0o600);
      // The reload is authenticated with the token Ardent still used.
      const reload = requests.find(item => item.url === '/api/v1/credentials/management/reload');
      expect(reload?.authorization).toBe('Bearer private-fixture-token');
      expect(reload?.body).toBe('{"overlap_seconds":300}');
      // Ardent refuses: it keeps its token, and so does the profile file.
      refuse = true; previous = undefined;
      const refused = await routes.request('/action', action({ profile: 'example', action: 'management-credential-rotate' }));
      expect(refused.status).toBe(422);
      expect(JSON.stringify(await refused.json())).toContain('HTTP 409');
      expect(await readFile(join(profile, '.env'), 'utf8')).toBe(env);
      // A token the agent's own environment supplies is not rotated through the file.
      vi.stubEnv('ARDENT_API_TOKEN', current);
      const fromEnvironment = await routes.request('/action', action({ profile: 'example', action: 'management-credential-rotate' }));
      expect(fromEnvironment.status).toBe(422);
      expect(JSON.stringify(await fromEnvironment.json())).toContain("node agent's environment");
      expect((await routes.request('/action', action({ profile: 'example', action: 'management-credential-rotate', body: { token: 'x' } }))).status).toBe(400);
    } finally { vi.restoreAllMocks(); }
  });

  it('submits missions and previews, pauses and resumes tasks and records development notes', async () => {
    const { routes, requests } = await fixtureProfile((request, response) => {
      response.setHeader('Content-Type', 'application/json');
      if (request.url === '/api/v1/sessions') response.end(JSON.stringify({ id: taskId, caller: 'management', context: 'mission', key: 'studio:p1', created_ms: 1, updated_ms: 1 }));
      else if (request.url === '/api/v1/missions' || request.url === '/api/v1/preview/tasks') response.writeHead(202).end(JSON.stringify({ task_id: taskId, state: 'queued' }));
      else if (request.url === `/api/v1/tasks/${taskId}/pause`) response.end(JSON.stringify({ task_id: taskId, state: 'running', admission: 'paused' }));
      else if (request.url === `/api/v1/tasks/${taskId}/resume`) response.writeHead(409).end(JSON.stringify({ error: { code: 'CONFLICT', message: 'Task already finished' } }));
      else if (request.url === '/api/v1/development') response.writeHead(201).end(JSON.stringify({ id: 'dev_1' }));
      else response.writeHead(404).end('{}');
    });
    const run = async (body: unknown) => routes.request('/action', action({ profile: 'example', ...body as object }));
    expect((await run({ action: 'session-open', body: { key: 'studio:p1', context: 'mission' } })).status).toBe(200);
    expect((await run({ action: 'session-open', body: { key: 'studio:p1', context: 'peer' } })).status).toBe(400);
    // Ardent answers 202; the agent settles the admission as 200 like task-submit.
    const submitted = await run({ action: 'mission-submit', body: missionBody });
    expect(submitted.status).toBe(200);
    expect(await submitted.json()).toEqual({ task_id: taskId, state: 'queued' });
    expect((await run({ action: 'preview-submit', body: { prompt: 'Say hello', overrides: { soul: '# Soul', model: 'fixture-model' } } })).status).toBe(200);
    const paused = await run({ action: 'task-pause', target: taskId });
    expect(paused.status).toBe(200);
    expect(await paused.json()).toEqual({ task_id: taskId, state: 'running', admission: 'paused' });
    // A finished task's 409 reaches the caller unchanged.
    expect((await run({ action: 'task-resume', target: taskId })).status).toBe(409);
    expect((await run({ action: 'development-note', body: { kind: 'operator_note', title: 'Tone', body: 'Shorter answers', author: 'operator' } })).status).toBe(201);
    expect(requests.filter(item => item.url !== '/api/v1/profile').map(item => [item.method, item.url])).toEqual([
      ['POST', '/api/v1/sessions'], ['POST', '/api/v1/missions'], ['POST', '/api/v1/preview/tasks'],
      ['POST', `/api/v1/tasks/${taskId}/pause`], ['POST', `/api/v1/tasks/${taskId}/resume`], ['POST', '/api/v1/development'],
    ]);
    expect(JSON.parse(requests.find(item => item.url === '/api/v1/missions')!.body)).toEqual(missionBody);
    expect(JSON.parse(requests.find(item => item.url === '/api/v1/sessions')!.body)).toEqual({ key: 'studio:p1', context: 'mission' });
  });

  it('refuses malformed or oversized mission, preview, pause and note requests before Ardent sees them', async () => {
    const { routes, requests } = await fixtureProfile((_request, response) => { response.writeHead(500).end('{}'); });
    const run = async (body: unknown) => (await routes.request('/action', action({ profile: 'example', ...body as object }))).status;
    expect(await run({ action: 'mission-submit', body: { ...missionBody, extra: true } })).toBe(400);
    expect(await run({ action: 'mission-submit', body: { ...missionBody, mission: { ...mission, allowed_actions: [] } } })).toBe(400);
    expect(await run({ action: 'mission-submit', body: { ...missionBody, objective: 'x'.repeat(16_001) } })).toBe(400);
    expect(await run({ action: 'mission-submit', body: { ...missionBody, context_items: [{ title: 'Big', text: 'x'.repeat(64 * 1024) }] } })).toBe(400);
    expect(await run({ action: 'mission-submit', body: { ...missionBody, idempotency_key: undefined } })).toBe(400);
    expect(await run({ action: 'preview-submit', body: { prompt: 'Hi', overrides: { temperature: 1 } } })).toBe(400);
    expect(await run({ action: 'task-pause' })).toBe(400);
    expect(await run({ action: 'task-pause', target: taskId, body: { now: true } })).toBe(400);
    expect(await run({ action: 'task-resume', target: '../config' })).toBe(400);
    expect(await run({ action: 'development-note', body: { kind: 'Bad Kind', title: 'x', body: 'y' } })).toBe(400);
    expect(await run({ action: 'development-note', body: { kind: 'note', title: 'x', body: 'y', author: 'runtime' } })).toBe(400);
    // A preview may carry a full soul and identity, which is more than the 200 KB other actions get.
    const soul = 'x'.repeat(131_072);
    // It reaches Ardent, whose server error comes back as a settled failure.
    expect(await run({ action: 'preview-submit', body: { prompt: 'Hi', overrides: { soul, identity: soul } } })).toBe(424);
    expect(requests.filter(item => item.url !== '/api/v1/profile').map(item => item.url)).toEqual(['/api/v1/preview/tasks']);
  });

  it('reads artifact manifests and development history with checked query parameters', async () => {
    const sha = 'd'.repeat(64);
    const { routes, requests } = await fixtureProfile((request, response) => {
      response.setHeader('Content-Type', 'application/json');
      if (request.url === `/api/v1/tasks/${taskId}/artifacts`) response.end(JSON.stringify({ artifacts: [] }));
      else if (request.url === `/api/v1/artifacts/${sha}/manifest`) response.end(JSON.stringify({ task_id: taskId, superseded_by_sha256: null, manifest: { sha256: sha } }));
      else if (request.url?.startsWith('/api/v1/development')) response.end(JSON.stringify({ records: [], next: null }));
      else if (request.url?.startsWith('/api/v1/sessions')) response.end(JSON.stringify({ sessions: [] }));
      else response.writeHead(404).end('{}');
    });
    expect(await (await routes.request(`/profiles/example/api/tasks/${taskId}/artifacts`)).json()).toEqual({ artifacts: [] });
    const manifest = await routes.request(`/profiles/example/api/artifacts/${sha}/manifest`);
    // A manifest is JSON, read like any resource, not relayed as artifact bytes.
    expect(manifest.headers.get('content-type')).toContain('application/json');
    expect(await manifest.json()).toMatchObject({ manifest: { sha256: sha } });
    expect((await routes.request('/profiles/example/api/development?after=eyJhIjoxfQ&limit=20&kind=skill_change&ignored=1')).status).toBe(200);
    expect((await routes.request('/profiles/example/api/sessions?context=mission')).status).toBe(200);
    expect((await routes.request('/profiles/example/api/development?kind=Bad')).status).toBe(400);
    expect((await routes.request('/profiles/example/api/sessions?context=peer')).status).toBe(400);
    expect((await routes.request(`/profiles/example/api/artifacts/${sha}/raw`)).status).toBe(404);
    expect(requests.filter(item => item.url !== '/api/v1/profile').map(item => item.url)).toEqual([
      `/api/v1/tasks/${taskId}/artifacts`, `/api/v1/artifacts/${sha}/manifest`,
      '/api/v1/development?after=eyJhIjoxfQ&limit=20&kind=skill_change', '/api/v1/sessions?context=mission',
    ]);
  });
});

describe('HiveSkills skill installation', () => {
  const revision = 'b'.repeat(64);
  const saved = 'c'.repeat(64);
  /** A ustar archive of [name, contents | null for a directory] entries, gzip-compressed like a HiveSkills release. */
  function archive(entries: Array<[string, string | null]>): Buffer {
    const blocks: Buffer[] = [];
    for (const [name, contents] of entries) {
      const body = Buffer.from(contents ?? '');
      const header = Buffer.alloc(512);
      header.write(name, 0, 100);
      header.write('0000644\0', 100); header.write('0000000\0', 108); header.write('0000000\0', 116);
      header.write(body.length.toString(8).padStart(11, '0') + '\0', 124);
      header.write('00000000000\0', 136);
      header.write('        ', 148);
      header.write(contents === null ? '5' : '0', 156);
      header.write('ustar\0', 257); header.write('00', 263);
      let sum = 0;
      for (const byte of header) sum += byte;
      header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
      blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
    }
    blocks.push(Buffer.alloc(1024));
    return gzipSync(Buffer.concat(blocks));
  }
  const skillMd = (version: string) => `---\nname: web-research\ndescription: Search the web carefully.\n---\n\n# Web research ${version}\n`;
  const release = (bytes: Buffer, extra: Record<string, unknown> = {}) => ({ source: 'hiveskills', name: 'web-research', version: '1.0.0',
    sha256: createHash('sha256').update(bytes).digest('hex'), archive_base64: bytes.toString('base64'), ...extra });
  /** Runs the owner script as the test user, the way runuser runs it as the Ardent owner. */
  const asTestUser = (_root: unknown, args: string[], timeout: number, input: Buffer) => new Promise<string>((resolve, reject) => {
    const child = execFile(process.execPath, args.slice(1), { timeout }, (error, stdout) => error ? reject(new Error(`Ardent owner command failed: ${error.code ?? 'unknown'}`)) : resolve(stdout));
    child.stdin?.end(input);
  });
  async function fixture(answer: (body: string) => [number, unknown]) {
    const puts: Array<{ url: string; body: string }> = [];
    const server = createServer((request, response) => {
      let body = '';
      request.on('data', chunk => { body += String(chunk); });
      request.on('end', () => {
        if (request.headers.authorization !== 'Bearer private-fixture-token') { response.writeHead(401).end('{}'); return; }
        response.setHeader('Content-Type', 'application/json');
        if (request.url === '/api/v1/profile') { response.end(JSON.stringify({ profile: 'example', product: 'Ardent' })); return; }
        puts.push({ url: request.url ?? '', body });
        const [status, reply] = answer(body);
        response.writeHead(status).end(JSON.stringify(reply));
      });
    });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Fixture listener absent');
    const home = await mkdtemp(join(tmpdir(), 'magnus-ardent-skill-'));
    dirs.push(home);
    const root = join(home, '.ardent');
    const profile = join(root, 'profiles/example');
    await mkdir(profile, { recursive: true });
    await writeFile(join(profile, 'config.yaml'), `schema_version: 1\nprofile: example\nname: Example\nexecution:\n  backend: llamacpp\napi:\n  host: 127.0.0.1\n  port: ${address.port}\n  token_env: ARDENT_API_TOKEN\na2a:\n  enabled: false\nskills:\n  directories: [skills]\n  enabled: []\n`);
    await writeFile(join(profile, '.env'), 'ARDENT_API_TOKEN=private-fixture-token\n', { mode: 0o600 });
    const target = { owner: 'fixture', home, root, install: join(home, 'install') };
    return { target, profile, puts, routes: createArdentRoutes(async () => target) };
  }

  it('installs a verified release as the owner, writes its receipt and enables it with the revision', async () => {
    const { readFile, readdir } = await import('node:fs/promises');
    const { target, profile, puts } = await fixture(() => [200, { revision: saved, activation_required: true }]);
    const bytes = archive([['SKILL.md', skillMd('1')], ['references', null], ['references/tools.md', '# Tools\n']]);
    const result = await installSkill(target, 'example', release(bytes, { enable: true, revision }), asTestUser);
    expect(result).toEqual({ source: 'hiveskills', name: 'web-research', version: '1.0.0', sha256: createHash('sha256').update(bytes).digest('hex'),
      files: 2, changed: true, enabled: true, revision: saved, enable_error: null, activation_required: true });
    expect(puts).toEqual([{ url: '/api/v1/skills/web-research', body: JSON.stringify({ enabled: true, revision }) }]);
    const skill = join(profile, 'skills/web-research');
    expect(await readFile(join(skill, 'SKILL.md'), 'utf8')).toBe(skillMd('1'));
    expect(await readFile(join(skill, 'references/tools.md'), 'utf8')).toBe('# Tools\n');
    expect(JSON.parse(await readFile(join(skill, '.hiveskills.json'), 'utf8'))).toMatchObject({ schema_version: 1, source: 'hiveskills', version: '1.0.0', sha256: result.sha256 });
    // Staging and previous copies are hidden from Ardent and removed.
    expect(await readdir(join(profile, 'skills'))).toEqual(['web-research']);
    // The same release again changes nothing.
    const again = await installSkill(target, 'example', release(bytes), asTestUser);
    expect(again).toMatchObject({ changed: false, enabled: false, revision: null, activation_required: false });
  });

  it('replaces a skill Magnus installed with a newer release and keeps it installed when enabling fails', async () => {
    const { readFile, access } = await import('node:fs/promises');
    const { target, profile } = await fixture(() => [409, { error: 'Configuration revision conflict' }]);
    await installSkill(target, 'example', release(archive([['SKILL.md', skillMd('1')], ['old.md', 'old']])), asTestUser);
    const next = archive([['SKILL.md', skillMd('2')]]);
    const result = await installSkill(target, 'example', release(next, { version: '2.0.0', enable: true, revision }), asTestUser);
    expect(result).toMatchObject({ version: '2.0.0', changed: true, enabled: false, revision: null, activation_required: true,
      enable_error: 'The Ardent configuration changed since it was read; enable the skill from the list' });
    expect(await readFile(join(profile, 'skills/web-research/SKILL.md'), 'utf8')).toBe(skillMd('2'));
    await expect(access(join(profile, 'skills/web-research/old.md'))).rejects.toThrow();
  });

  it('reports the receipts of the HiveSkills releases it installed, and leaves local skills out', async () => {
    const { target, profile, routes } = await fixture(() => [200, { revision: saved, activation_required: true }]);
    expect(await readSkillReceipts(target, 'example')).toEqual({ schema_version: 1, skills: [] });
    const bytes = archive([['SKILL.md', skillMd('1')]]);
    const result = await installSkill(target, 'example', release(bytes), asTestUser);
    await mkdir(join(profile, 'skills/local-notes'), { recursive: true });
    await writeFile(join(profile, 'skills/local-notes/SKILL.md'), '---\nname: local-notes\ndescription: Mine.\n---\n');
    await mkdir(join(profile, 'skills/forged'), { recursive: true });
    await writeFile(join(profile, 'skills/forged/.hiveskills.json'), '{"not":"a receipt"}');
    const expected = { schema_version: 1, skills: [{ name: 'web-research', version: '1.0.0', sha256: result.sha256 }] };
    expect(await readSkillReceipts(target, 'example')).toEqual(expected);
    const response = await routes.request('/profiles/example/skill-receipts');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(expected);
    expect((await routes.request('/profiles/missing/skill-receipts')).status).toBe(503);
  });

  it('never replaces a local skill and checks the archive before anything is written', async () => {
    const { readFile } = await import('node:fs/promises');
    const { target, profile, routes } = await fixture(() => [500, {}]);
    await mkdir(join(profile, 'skills/web-research'), { recursive: true });
    await writeFile(join(profile, 'skills/web-research/SKILL.md'), '---\nname: web-research\ndescription: Mine.\n---\n');
    const bytes = archive([['SKILL.md', skillMd('1')]]);
    await expect(installSkill(target, 'example', release(bytes), asTestUser)).rejects.toThrow(SkillInstallRefused);
    expect(await readFile(join(profile, 'skills/web-research/SKILL.md'), 'utf8')).toContain('Mine.');
    const send = (body: unknown) => routes.request('/action', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const tampered = await send({ profile: 'example', action: 'skill-install', body: { ...release(bytes), sha256: 'a'.repeat(64) } });
    expect(tampered.status).toBe(400);
    expect(await tampered.json()).toEqual({ success: false, error: { code: 'SKILL_ARCHIVE_INVALID', message: 'Skill archive digest differs from the catalog release' } });
    const unsafe = archive([['SKILL.md', skillMd('1')], ['../escape.md', 'x']]);
    expect(await (await send({ profile: 'example', action: 'skill-install', body: release(unsafe) })).json()).toMatchObject({ error: { code: 'SKILL_ARCHIVE_INVALID' } });
    const renamed = archive([['SKILL.md', skillMd('1').replace('name: web-research', 'name: other')]]);
    expect(await (await send({ profile: 'example', action: 'skill-install', body: release(renamed) })).json()).toMatchObject({ error: { message: 'Skill archive is invalid: SKILL.md names the skill other, not web-research' } });
    expect((await send({ profile: 'example', action: 'skill-install', body: { ...release(bytes), enable: true } })).status).toBe(400);
    expect((await send({ profile: 'example', action: 'skill-install', target: 'web-research', body: release(bytes) })).status).toBe(400);
    // A checked archive still needs a root node manager to install as the owner.
    if (process.getuid?.() !== 0) expect(await (await send({ profile: 'example', action: 'skill-install', body: release(bytes) })).json())
      .toEqual({ success: false, error: { code: 'ARDENT_ACTION_FAILED', message: 'Ardent skill installation requires a root node manager' } });
  });
});

describe('Ardent management request bodies', () => {
  it('stay inside the request body limit of the pinned Ardent for every action that reaches the profile', async () => {
    const { createRequire } = await import('node:module');
    const { dirname } = await import('node:path');
    const { pathToFileURL } = await import('node:url');
    const entry = createRequire(import.meta.url).resolve('@hivemagnus/ardent');
    const { MANAGEMENT_BODY_LIMIT_BYTES } = await import(pathToFileURL(join(dirname(entry), 'api.js')).href) as { MANAGEMENT_BODY_LIMIT_BYTES: number };
    expect(ARDENT_MANAGEMENT_BODY_LIMIT_BYTES).toBe(MANAGEMENT_BODY_LIMIT_BYTES);
    const actions = ['session-open', 'config-validate', 'config-save', 'peer-validate', 'peer-save', 'identity-save', 'identity-restore', 'provider-test',
      'channel-test', 'peer-test', 'memory-search', 'task-submit', 'task-cancel', 'mission-submit', 'task-pause', 'task-resume', 'preview-submit',
      'development-note', 'skill-set', 'task-recovery', 'artifact-import', 'hivemem-credential-reload', 'peer-credential-reload',
      'lucent-mode', 'lucent-rollback', 'lucent-review', 'lucent-challenge', 'lucent-strategy', 'lucent-feedback'] as const;
    for (const action of actions) {
      expect(ardentActionReachesProfile(action), action).toBe(true);
      expect(ardentActionBodyLimit(action), action).toBeLessThan(MANAGEMENT_BODY_LIMIT_BYTES);
    }
    // The skill archive is larger, but the agent unpacks it itself; only the small enable request reaches Ardent.
    expect(ardentActionBodyLimit('skill-install')).toBeGreaterThan(MANAGEMENT_BODY_LIMIT_BYTES);
    expect(ardentActionReachesProfile('skill-install')).toBe(false);
    expect(ardentActionReachesProfile('management-credential-rotate')).toBe(false);
  });
});

describe('relayBody', () => {
  it('ends an idle event stream cleanly and fails an idle download', async () => {
    const stalled = () => new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array([1])); } });
    for (const idle of ['close', 'error'] as const) {
      const abort = new AbortController();
      const upstream = stalled();
      const source = upstream.getReader();
      // An upstream that fails once aborted, as fetch bodies do.
      const linked = new ReadableStream<Uint8Array>({ async pull(controller) {
        const next = await Promise.race([source.read(), new Promise<never>((_, reject) => abort.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))]);
        if (next.done) controller.close(); else controller.enqueue(next.value);
      } });
      const relay = relayBody(linked, abort, { idleMs: 20, idle });
      const reader = relay.getReader();
      expect((await reader.read()).value).toEqual(new Uint8Array([1]));
      if (idle === 'close') expect((await reader.read()).done).toBe(true);
      else await expect(reader.read()).rejects.toThrow();
      expect(abort.signal.aborted).toBe(true);
    }
  });

  it('rejects an invalid artifact cap', () => {
    const previous = process.env['MAGNUS_AGENT_ARDENT_ARTIFACT_MAX_BYTES'];
    try {
      process.env['MAGNUS_AGENT_ARDENT_ARTIFACT_MAX_BYTES'] = '0';
      expect(() => ardentArtifactMaxBytes()).toThrow();
      delete process.env['MAGNUS_AGENT_ARDENT_ARTIFACT_MAX_BYTES'];
      expect(ardentArtifactMaxBytes()).toBe(64 * 1024 * 1024);
    } finally {
      if (previous === undefined) delete process.env['MAGNUS_AGENT_ARDENT_ARTIFACT_MAX_BYTES']; else process.env['MAGNUS_AGENT_ARDENT_ARTIFACT_MAX_BYTES'] = previous;
    }
  });
});

describe('profile HiveMem credential', () => {
  it('sets the token key atomically and keeps every other line private', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'magnus-ardent-credential-'));
    dirs.push(dir);
    const { readFile, stat, readdir } = await import('node:fs/promises');
    await writeFile(join(dir, '.env'), 'ARDENT_API_TOKEN=private-fixture-token\nARDENT_HIVEMEM_TOKEN=old.fixture.token\n', { mode: 0o600 });
    await writeProfileCredential(dir, 'ARDENT_HIVEMEM_TOKEN', 'new.fixture.token');
    expect(await readFile(join(dir, '.env'), 'utf8')).toBe('ARDENT_API_TOKEN=private-fixture-token\nARDENT_HIVEMEM_TOKEN=new.fixture.token\n');
    expect((await stat(join(dir, '.env'))).mode & 0o777).toBe(0o600);
    expect(await readdir(dir)).toEqual(['.env']);
    await expect(writeProfileCredential(dir, 'ARDENT_HIVEMEM_TOKEN', 'not a token\nINJECTED=1')).rejects.toThrow();
    const { chmod } = await import('node:fs/promises');
    await chmod(join(dir, '.env'), 0o644);
    await expect(writeProfileCredential(dir, 'ARDENT_HIVEMEM_TOKEN', 'new.fixture.token')).rejects.toThrow(/invalid/);
  });

  it('accepts the credential action only with a token and only as root', async () => {
    const home = await mkdtemp(join(tmpdir(), 'magnus-ardent-credential-route-'));
    dirs.push(home);
    const routes = createArdentRoutes(async () => ({ owner: 'fixture', home, root: join(home, '.ardent'), install: join(home, 'install') }));
    const send = (body: unknown) => routes.request('/action', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const refused = await send({ profile: 'example', action: 'hivemem-credential-set', body: { token: 'a.b.c' } });
    // The handler finished with a refusal: a settled failure, not an unknown outcome.
    expect(refused.status).toBe(422);
    expect(JSON.stringify(await refused.json())).not.toContain('a.b.c');
    expect((await send({ profile: 'example', action: 'hivemem-credential-set', target: 'x', body: { token: 'a.b.c' } })).status).toBe(400);
  });

  it('writes the model API key only as ARDENT_LLAMA_API_KEY with a key-shaped value', async () => {
    const { readFile, stat } = await import('node:fs/promises');
    const dir = await mkdtemp(join(tmpdir(), 'magnus-ardent-model-key-'));
    dirs.push(dir);
    await writeFile(join(dir, '.env'), 'ARDENT_API_TOKEN=private-fixture-token\n', { mode: 0o600 });
    expect(await writeProfileEnv(dir, 'ARDENT_LLAMA_API_KEY', 'sk-fixture-model-key-0000')).toBe(true);
    expect(await writeProfileEnv(dir, 'ARDENT_LLAMA_API_KEY', 'sk-fixture-model-key-0000')).toBe(false);
    expect(await readFile(join(dir, '.env'), 'utf8')).toBe('ARDENT_API_TOKEN=private-fixture-token\nARDENT_LLAMA_API_KEY=sk-fixture-model-key-0000\n');
    expect((await stat(join(dir, '.env'))).mode & 0o777).toBe(0o600);
    await expect(writeProfileEnv(dir, 'ARDENT_LLAMA_API_KEY', 'sk-fixture-key\nARDENT_API_TOKEN=injected')).rejects.toThrow();
    await expect(writeProfileEnv(dir, 'ARDENT_LLAMA_API_KEY', 'short')).rejects.toThrow();
  });

  it('accepts the model credential action only with a key and only as root, and never echoes the key', async () => {
    const home = await mkdtemp(join(tmpdir(), 'magnus-ardent-model-key-route-'));
    dirs.push(home);
    const routes = createArdentRoutes(async () => ({ owner: 'fixture', home, root: join(home, '.ardent'), install: join(home, 'install') }));
    const send = (body: unknown) => routes.request('/action', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const refused = await send({ profile: 'example', action: 'model-credential-set', body: { api_key: 'sk-fixture-model-key-0000' } });
    expect(refused.status).toBe(422);
    expect(JSON.stringify(await refused.json())).not.toContain('sk-fixture-model-key-0000');
    expect((await send({ profile: 'example', action: 'model-credential-set', target: 'x', body: { api_key: 'sk-fixture-model-key-0000' } })).status).toBe(400);
    expect(ardentActionReachesProfile('model-credential-set')).toBe(false);
  });
});

it('writes the manager receipt as 0600 whatever the umask', async () => {
  const { writeManagerReceipt } = await import('./ardent-manager.js');
  const { mkdtemp, stat } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const directory = await mkdtemp(join(tmpdir(), 'magnus-receipt-'));
  const previous = process.umask(0o022);
  try {
    await writeManagerReceipt(join(directory, 'package-receipt.json'), { schemaVersion: 1 });
    expect((await stat(join(directory, 'package-receipt.json'))).mode & 0o777).toBe(0o600);
    await expect(writeManagerReceipt(join(directory, 'package-receipt.json'), { schemaVersion: 1 })).rejects.toThrow();
  } finally { process.umask(previous); }
});
