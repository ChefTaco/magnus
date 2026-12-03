// Runs as root inside a throwaway container (scripts/test-owner-file-work.mjs). It creates an
// ordinary account, lets that account try the link swaps a root agent has to survive, and checks
// with the built agent that root's own files are never read or written through them.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { chmod, chown, link, lstat, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';

assert.equal(process.getuid(), 0, 'this fixture must run as root');
const dist = '/source/packages/agent/dist';
const { ownerFs, OwnerFsError } = await import(`${dist}/utils/owner-fs.js`);
const { makeDirectoriesWithoutLinks, openWithoutLinks, PathChangedError } = await import(`${dist}/utils/safe-open.js`);
const { replaceToken } = await import(`${dist}/credential-renewal.js`);
const { readArdentState, writeProfileEnv } = await import(`${dist}/executors/ardent-manager.js`);
const { configureHermes } = await import(`${dist}/executors/hermes-manager.js`);

const ACCOUNT = 'magnus-owner';
execFileSync('/usr/sbin/groupadd', ['magnus-extra']);
execFileSync('/usr/sbin/useradd', ['--create-home', '--shell', '/bin/bash', '--groups', 'magnus-extra', ACCOUNT]);
const uid = Number(execFileSync('/usr/bin/id', ['-u', ACCOUNT], { encoding: 'utf8' }));
const gid = Number(execFileSync('/usr/bin/id', ['-g', ACCOUNT], { encoding: 'utf8' }));
const extraGid = Number(execFileSync('/usr/bin/getent', ['group', 'magnus-extra'], { encoding: 'utf8' }).split(':')[2]);
const home = `/home/${ACCOUNT}`;

// What root must keep to itself: a directory only root can enter, standing in for the agent's
// install directory (its EnvironmentFile) and for a system file such as /etc/ld.so.preload.
const ROOT_DIR = '/etc/magnus-agent-fixture';
const AGENT_SECRET = 'fixture-agent-secret-0000000000000000';
const AGENT_ENV = `NODE_MANAGER_SECRET=${AGENT_SECRET}\nHERMES_HIVEMEM_TOKEN=agent.fixture.token\n`;
await mkdir(ROOT_DIR, { mode: 0o700 });
await writeFile(join(ROOT_DIR, '.env'), AGENT_ENV, { mode: 0o600 });
await writeFile(join(ROOT_DIR, 'config.yaml'), 'root: only\n', { mode: 0o600 });
// Readable only through a supplementary group of the account.
await mkdir('/srv/magnus-extra', { mode: 0o750 });
await chown('/srv/magnus-extra', 0, extraGid);
await writeFile('/srv/magnus-extra/shared', 'group secret\n', { mode: 0o640 });
await chown('/srv/magnus-extra/shared', 0, extraGid);

/** Run a shell command as the account, the way the account's own processes would. */
function asAccount(script) {
  execFileSync('/bin/sh', ['-c', script], { uid, gid, cwd: home, env: { PATH: '/usr/bin:/bin', HOME: home } });
}
async function rootDirectoryUntouched() {
  assert.deepEqual((await readdir(ROOT_DIR)).sort(), ['.env', 'config.yaml']);
  assert.equal(await readFile(join(ROOT_DIR, '.env'), 'utf8'), AGENT_ENV);
  assert.equal(await readFile(join(ROOT_DIR, 'config.yaml'), 'utf8'), 'root: only\n');
  for (const name of ['.env', 'config.yaml']) assert.equal((await lstat(join(ROOT_DIR, name))).uid, 0);
}
async function reset(path) {
  await rm(path, { recursive: true, force: true });
}

test('the child is the account: its uid and gid, no supplementary group, nothing of root\'s environment', async () => {
  process.env.NODE_MANAGER_SECRET = AGENT_SECRET;
  const files = await ownerFs(home);
  assert.deepEqual(files.account, { name: ACCOUNT, uid, gid, home });
  const [identity] = await files.batch([{ op: 'identity' }]);
  assert.equal(identity.uid, uid);
  assert.equal(identity.gid, gid);
  assert.deepEqual(identity.groups, [gid], 'the account\'s other groups are not carried over');
  // A login of the account, with its groups, reaches the group file; the child, without that group, does not.
  assert.equal(execFileSync('/usr/bin/setpriv', [`--reuid=${uid}`, `--regid=${gid}`, '--init-groups', '/bin/cat', '/srv/magnus-extra/shared'], { encoding: 'utf8' }), 'group secret\n');
  const shared = await ownerFs('/srv/magnus-extra', { euid: 0, account: async () => files.account,
    lstat: async () => ({ uid, mode: 0o750, isSymbolicLink: () => false, isDirectory: () => true }), realpath: async path => path });
  await assert.rejects(shared.read('/srv/magnus-extra/shared'), { code: 'EACCES' });
});

test('what the helper creates belongs to the account, with no chown', async () => {
  const files = await ownerFs(join(home, '.hermes'));
  await files.mkdir(join(home, '.hermes'), { recursive: true });
  await files.write(join(home, '.hermes', '.env'), 'A=1\n', { mode: 0o600, owner: { uid: 0, gid: 0 } });
  for (const path of [join(home, '.hermes'), join(home, '.hermes', '.env')]) {
    const info = await lstat(path);
    assert.equal(info.uid, uid);
    assert.equal(info.gid, gid);
  }
  assert.equal((await lstat(join(home, '.hermes', '.env'))).mode & 0o777, 0o600);
  await reset(join(home, '.hermes'));
});

test('a directory swapped for a link: root by path writes into root\'s directory, the helper cannot', async () => {
  asAccount(`ln -s ${ROOT_DIR} ${home}/.hermes`);
  // The control: this is what a by-path write as root does with the same link.
  const control = join(home, '.hermes', 'control-by-path');
  await writeFile(control, 'attacker content\n');
  assert.equal(await readFile(join(ROOT_DIR, 'control-by-path'), 'utf8'), 'attacker content\n');
  await rm(join(ROOT_DIR, 'control-by-path'));

  const files = await ownerFs(join(home, '.hermes'));
  assert.equal(files.account?.uid, uid, 'the account is taken from who controls the path, not from what the link points to');
  await assert.rejects(files.write(join(home, '.hermes', 'config.yaml'), 'attacker content\n'), { code: 'EACCES' });
  await assert.rejects(files.write(join(home, '.hermes', 'ld.so.preload'), '/opt/example/x.so\n'), { code: 'EACCES' });
  await assert.rejects(files.read(join(home, '.hermes', '.env')), { code: 'EACCES' });
  await assert.rejects(files.remove(join(home, '.hermes', '.env')), error => error instanceof OwnerFsError);
  await assert.rejects(files.rename(join(home, '.hermes', '.env'), join(home, '.hermes', 'moved')), error => error instanceof OwnerFsError);
  // Left unreadable by an earlier root agent is one thing; reached through a link is refused.
  await assert.rejects(files.read(join(home, '.hermes', '.env'), { rootOwnedFallback: true }), error => error instanceof PathChangedError);
  await rootDirectoryUntouched();
  await reset(join(home, '.hermes'));
});

test('a file swapped for a link to root\'s file is neither read nor written through', async () => {
  asAccount(`mkdir ${home}/.hermes && ln -s ${ROOT_DIR}/.env ${home}/.hermes/.env`);
  // The control: root by path reads its own secret through the account's link.
  assert.match(await readFile(join(home, '.hermes', '.env'), 'utf8'), /fixture-agent-secret/);
  const files = await ownerFs(join(home, '.hermes'));
  await assert.rejects(files.read(join(home, '.hermes', '.env')), { code: 'ELOOP' });
  await assert.rejects(files.read(join(home, '.hermes', '.env'), { follow: true }), { code: 'EACCES' });
  await files.write(join(home, '.hermes', '.env'), 'OWN=1\n');
  assert.equal((await lstat(join(home, '.hermes', '.env'))).isFile(), true, 'the link is replaced, not followed');
  await rootDirectoryUntouched();
  await reset(join(home, '.hermes'));
});

test('a file a root agent left unreadable to the account is still read, but never a hard link to another file of root', async () => {
  asAccount(`mkdir -p ${home}/.hermes/plugins`);
  const marker = join(home, '.hermes', 'plugins', '.magnus-registry-example.json');
  await writeFile(marker, '{"revision":7}', { mode: 0o600 });
  const files = await ownerFs(join(home, '.hermes'));
  await assert.rejects(files.read(marker), { code: 'EACCES' });
  assert.equal((await files.read(marker, { rootOwnedFallback: true })).data.toString(), '{"revision":7}');
  // With fs.protected_hardlinks off the account could do this itself; root does it here to stand in.
  await rm(marker);
  await link(join(ROOT_DIR, '.env'), marker);
  await assert.rejects(files.read(marker, { rootOwnedFallback: true }), /not a private file of root/);
  await rm(marker);
  await rootDirectoryUntouched();
  await reset(join(home, '.hermes'));
});

test('Ardent profile environment: written as the account, and not through a swapped profile directory', async () => {
  const profile = join(home, '.ardent', 'profiles', 'example');
  asAccount(`mkdir -p ${profile} && printf 'ARDENT_API_TOKEN=private-fixture-token\\n' > ${profile}/.env && chmod 600 ${profile}/.env`);
  assert.equal(await writeProfileEnv(profile, 'ARDENT_INSTANCE_REF', 'node-1.example'), true);
  assert.equal(await readFile(join(profile, '.env'), 'utf8'), 'ARDENT_API_TOKEN=private-fixture-token\nARDENT_INSTANCE_REF=node-1.example\n');
  assert.equal((await lstat(join(profile, '.env'))).uid, uid);
  assert.equal((await lstat(join(profile, '.env'))).mode & 0o777, 0o600);
  // The account swaps its profile directory for a link to root's directory, whose .env passes every check a path can make.
  asAccount(`mv ${profile} ${profile}.real && ln -s ${ROOT_DIR} ${profile}`);
  await assert.rejects(writeProfileEnv(profile, 'ARDENT_INSTANCE_REF', 'node-2.example'));
  await rootDirectoryUntouched();
  await reset(join(home, '.ardent'));
});

test('Ardent management token: a profile cannot have root read or send the agent\'s secret', async () => {
  const seen = [];
  const server = createServer((request, response) => {
    seen.push(String(request.headers.authorization));
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ profile: 'example', product: 'Ardent' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const profile = join(home, '.ardent', 'profiles', 'example');
    const config = `schema_version: 1\nprofile: example\nname: Example\nexecution:\n  backend: llamacpp\napi:\n  host: 127.0.0.1\n  port: ${server.address().port}\n  token_env: NODE_MANAGER_SECRET\na2a:\n  enabled: false\n`;
    asAccount(`mkdir -p ${profile}`);
    await writeFile(join(profile, 'config.yaml'), config);
    await chown(join(profile, 'config.yaml'), uid, gid);
    // The profile names the agent's secret as its token variable and points its .env at the agent's own file.
    asAccount(`ln -s ${ROOT_DIR}/.env ${profile}/.env`);
    process.env.NODE_MANAGER_SECRET = AGENT_SECRET;
    const state = await readArdentState({ owner: ACCOUNT, home, root: join(home, '.ardent'), install: join(home, '.local/share/ardent') });
    assert.equal(state.profiles[0].running, false);
    assert.equal(seen.some(header => header.includes(AGENT_SECRET)), false, 'the agent secret was sent to the profile\'s port');
    assert.deepEqual(seen, []);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await reset(join(home, '.ardent'));
  }
});

test('credential renewal: the token is replaced as the account, and not in root\'s file', async () => {
  const file = join(home, '.hermes', '.env');
  asAccount(`mkdir ${home}/.hermes && printf 'OTHER=1\\nHERMES_HIVEMEM_TOKEN=old.fixture.token\\n' > ${file} && chmod 600 ${file}`);
  await replaceToken(file, 'HERMES_HIVEMEM_TOKEN', 'new.fixture.token');
  assert.equal(await readFile(file, 'utf8'), 'OTHER=1\nHERMES_HIVEMEM_TOKEN=new.fixture.token\n');
  assert.equal((await lstat(file)).uid, uid);
  assert.equal((await lstat(file)).mode & 0o777, 0o600);
  // The account points the Hermes home at root's directory: its .env is a regular 0600 file with one such key.
  asAccount(`mv ${home}/.hermes ${home}/.hermes.real && ln -s ${ROOT_DIR} ${home}/.hermes`);
  await assert.rejects(replaceToken(file, 'HERMES_HIVEMEM_TOKEN', 'new.fixture.token'));
  await rootDirectoryUntouched();
  await reset(join(home, '.hermes'));
  await reset(join(home, '.hermes.real'));
});

test('Hermes configuration: written as the account, and not through a swapped home', async () => {
  const hermes = join(home, '.hermes');
  const configuration = { openaiRuntime: 'auto', router: { baseUrl: 'https://router.example.com/v1', model: 'magnus/auto', apiKey: 'router-fixture-key' } };
  await configureHermes({ hermesHome: hermes, hermesBin: join(home, '.local/bin/hermes') }, configuration);
  for (const name of ['config.yaml', '.env', '.magnus-managed.json']) {
    const info = await lstat(join(hermes, name));
    assert.equal(info.uid, uid, `${name} belongs to the account`);
    assert.equal(info.mode & 0o077, 0, `${name} is private`);
  }
  assert.match(await readFile(join(hermes, '.env'), 'utf8'), /MAGNUS_ROUTER_API_KEY=router-fixture-key/);
  asAccount(`mv ${hermes} ${hermes}.real && ln -s ${ROOT_DIR} ${hermes}`);
  await assert.rejects(configureHermes({ hermesHome: hermes, hermesBin: join(home, '.local/bin/hermes') }, configuration));
  await rootDirectoryUntouched();
  await reset(hermes);
  await reset(`${hermes}.real`);
});

test('a swap raced against the write never lands in root\'s directory', async () => {
  const hermes = join(home, '.hermes');
  asAccount(`mkdir ${hermes}.real`);
  // The account flips its home between a real directory and a link to root's directory as fast as it can.
  const flipper = spawn('/usr/local/bin/node', ['-e', `
    const fs = require('fs');
    const end = Date.now() + 4000;
    while (Date.now() < end) {
      try { fs.symlinkSync(${JSON.stringify(ROOT_DIR)}, ${JSON.stringify(hermes)}); } catch {}
      try { fs.unlinkSync(${JSON.stringify(hermes)}); } catch {}
      try { fs.renameSync(${JSON.stringify(`${hermes}.real`)}, ${JSON.stringify(hermes)}); } catch {}
      try { fs.renameSync(${JSON.stringify(hermes)}, ${JSON.stringify(`${hermes}.real`)}); } catch {}
    }`], { uid, gid, cwd: home, env: { PATH: '/usr/bin:/bin' }, stdio: 'ignore' });
  const done = new Promise(resolve => flipper.on('close', resolve));
  let attempts = 0;
  let written = 0;
  let finished = false;
  void done.then(() => { finished = true; });
  while (!finished) {
    attempts++;
    try {
      const files = await ownerFs(hermes);
      await files.batch([{ op: 'mkdir', path: hermes, recursive: true, optional: true }, { op: 'write', path: join(hermes, 'config.yaml'), data: Buffer.from('attacker content\n').toString('base64') },
        { op: 'write', path: join(hermes, 'ld.so.preload'), data: Buffer.from('/opt/example/x.so\n').toString('base64') }]).then(results => { if (results[1].ok) written++; });
    } catch { /* a refusal is the expected outcome of most attempts */ }
  }
  assert.ok(attempts >= 5, `only ${attempts} attempts raced the swap`);
  await rootDirectoryUntouched();
  console.log(`raced ${attempts} writes against the swap (${written} landed in the account's own directory); root's directory is unchanged`);
  await reset(hermes);
  await reset(`${hermes}.real`);
});

test('path walks without links: a swapped directory component is refused, for reads and for new directories', async () => {
  const shared = '/srv/magnus-files';
  await mkdir(join(shared, 'project'), { recursive: true });
  await chown(shared, uid, gid);
  await chown(join(shared, 'project'), uid, gid);
  await writeFile(join(shared, 'project', 'notes.txt'), 'notes\n');
  const handle = await openWithoutLinks(join(shared, 'project', 'notes.txt'), constants.O_RDONLY);
  assert.equal((await handle.readFile()).toString(), 'notes\n');
  await handle.close();
  asAccount(`mv ${shared}/project ${shared}/project.real && ln -s ${ROOT_DIR} ${shared}/project`);
  // The control: an ordinary open as root follows the link into root's directory.
  assert.match(await readFile(join(shared, 'project', '.env'), 'utf8'), /fixture-agent-secret/);
  await assert.rejects(openWithoutLinks(join(shared, 'project', '.env'), constants.O_RDONLY), error => error instanceof PathChangedError);
  await assert.rejects(makeDirectoriesWithoutLinks(join(shared, 'project', 'made', 'deeper')), error => error instanceof PathChangedError);
  await rootDirectoryUntouched();
  await rename(join(shared, 'project.real'), join(shared, 'restored'));
  await chmod(shared, 0o755);
});
