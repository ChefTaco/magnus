// Runs as root inside a throwaway container (scripts/test-agent-install-ownership.mjs). The
// installed agent is laid out the way older installers and self-upgrades left it: every file
// under the install directory belongs to the account that installed it. The new agent is then
// started through its launcher, as the service does.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

assert.equal(process.getuid(), 0, 'this fixture must run as root');
const SOURCE = '/install-source/package';
const VERSION = JSON.parse(readFileSync(join(SOURCE, 'package.json'), 'utf8')).version;
const ACCOUNT = 'magnus-deploy';
execFileSync('/usr/sbin/useradd', ['--create-home', '--shell', '/bin/bash', ACCOUNT]);
const uid = Number(execFileSync('/usr/bin/id', ['-u', ACCOUNT], { encoding: 'utf8' }));
const gid = Number(execFileSync('/usr/bin/id', ['-g', ACCOUNT], { encoding: 'utf8' }));
const home = `/home/${ACCOUNT}`;
const sh = (script, options = {}) => execFileSync('/bin/sh', ['-c', script], { encoding: 'utf8', ...options });
/** Whether the account can do this, as one of its own processes would try it. */
const accountCan = script => spawnSync('/bin/sh', ['-c', script], { uid, gid, cwd: home, env: { PATH: '/usr/bin:/bin', HOME: home }, stdio: 'ignore' }).status === 0;
const owned = path => { const info = lstatSync(path); return `${info.uid}:${info.gid} ${(info.mode & 0o7777).toString(8)}`; };
/** Entries under `dir` that are not root's, or that group or others may write. */
const notRoots = dir => sh(`find ${dir} \\( ! -user root -o \\( ! -type l -perm /022 \\) \\) -print | head -20`).trim();

/** The layout an installer run by `account` and a self-upgrade under it left behind. */
function layOut(dir, port) {
  const version = join(dir, 'versions', VERSION);
  const packageDirectory = join(version, 'node_modules/@hivemagnus/magnus-agent');
  mkdirSync(join(version, 'node_modules/@hivemagnus'), { recursive: true });
  cpSync(SOURCE, packageDirectory, { recursive: true, verbatimSymlinks: true });
  mkdirSync(join(dir, 'launcher'));
  cpSync(join(packageDirectory, 'launcher/launcher.mjs'), join(dir, 'launcher/launcher.mjs'));
  symlinkSync(`versions/${VERSION}`, join(dir, 'current'));
  symlinkSync(`versions/${VERSION}`, join(dir, 'last-good'));
  symlinkSync('current/node_modules', join(dir, 'node_modules'));
  mkdirSync(join(dir, 'staging'));
  mkdirSync(join(dir, 'certs'), { mode: 0o700 });
  writeFileSync(join(dir, 'certs/agent.key'), 'fixture key material\n', { mode: 0o600 });
  writeFileSync(join(dir, 'ardent-package.tgz'), 'fixture archive\n', { mode: 0o600 });
  writeFileSync(join(dir, 'upgrade-state.json'), `${JSON.stringify({ state: 'confirmed', to: VERSION })}\n`, { mode: 0o600 });
  writeFileSync(join(dir, '.env'), ['NODE_ENV=development', 'ALLOW_INSECURE_HTTP=true', `NODE_MANAGER_PORT=${port}`, 'CONTROL_API_URL=https://127.0.0.1:9',
    'HOST_FQDN=node-a.example.com', 'MAGNUS_AGENT_PRIVILEGED=true', 'MAGNUS_AGENT_SELF_UPGRADE=false', ''].join('\n'), { mode: 0o600 });
  sh(`chown -R -h ${ACCOUNT}:${ACCOUNT} ${dir}`);
  // As on a node: the agent's umask made the version private, and some entries are group-writable.
  sh(`chmod -R go-rwx ${version} && chmod 775 ${dir}/launcher ${dir}/versions && chmod 664 ${dir}/launcher/launcher.mjs`);
  return { packageDirectory, entry: join(packageDirectory, 'dist/index.js') };
}

async function ping(port) {
  try { const response = await fetch(`http://127.0.0.1:${port}/api/v1/ping`, { signal: AbortSignal.timeout(2000) }); return response.ok ? await response.json() : null; }
  catch { return null; }
}
/** Start the agent as the unit does: root runs the launcher from the install directory. */
function startService(dir) {
  const child = spawn('/usr/local/bin/node', [join(dir, 'launcher/launcher.mjs')], { cwd: dir, env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/root' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
  const exited = new Promise(resolve => child.on('close', code => resolve(code)));
  return { child, output: () => output, exited };
}

const DIR = '/opt/magnus-agent';
mkdirSync('/srv/outside');
// What must not change: a file of the account's with a second name inside the tree, and a root-owned tree a link in it names.
writeFileSync('/srv/outside/shared.js', '// shared with the account\n');
sh(`chown ${ACCOUNT}:${ACCOUNT} /srv/outside/shared.js && chmod 664 /srv/outside/shared.js`);
mkdirSync('/srv/outside/trusted');
writeFileSync('/srv/outside/trusted/notes.txt', 'root keeps this\n');
const layout = layOut(DIR, 4100);
linkSync('/srv/outside/shared.js', join(DIR, 'launcher/shared.js'));
symlinkSync('/srv/outside/trusted', join(DIR, 'linked'));
sh(`chown -h ${ACCOUNT}:${ACCOUNT} ${DIR}/linked`);
const outsideBefore = Object.fromEntries(['/', '/opt', '/srv', '/srv/outside', '/srv/outside/shared.js', '/srv/outside/trusted', '/srv/outside/trusted/notes.txt', home, '/etc/passwd', '/tmp']
  .map(path => [path, owned(path)]));

test('before: the account that installed the agent decides what root runs', () => {
  assert.equal(owned(DIR).startsWith(`${uid}:${gid}`), true);
  assert.equal(accountCan(`test -w ${layout.entry} && test -w ${DIR}/launcher/launcher.mjs && test -r ${DIR}/.env`), true);
});

test('check, run by an installer from the account\'s home, passes and says what a start will do; it changes nothing', () => {
  const result = spawnSync('/usr/local/bin/node', [layout.entry, 'check', '--json', '--env-file', join(DIR, '.env')], { cwd: home, encoding: 'utf8', env: { PATH: '/usr/local/bin:/usr/bin:/bin' } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.installDirectory.path, DIR);
  assert.equal(report.installDirectory.state, 'taken-at-start');
  assert.ok(report.installDirectory.problems > 1000, `only ${report.installDirectory.problems} entries were reported`);
  assert.match(report.notes[0], /at its next start it makes everything in that directory root's/);
  assert.match(report.notes[0], /sudo chown -R -h root:root '\/opt\/magnus-agent' && sudo chmod -R go-w '\/opt\/magnus-agent'/);
  assert.equal(owned(DIR).startsWith(`${uid}:${gid}`), true);
  assert.equal(owned(layout.entry).startsWith(`${uid}:${gid}`), true);
});

test('the new agent starts, takes the whole tree for root, and the account can no longer change what root runs', async () => {
  const entries = Number(sh(`find ${DIR} | wc -l`));
  // One of the account's processes opens the agent's entry point for writing now, and writes to it in ten seconds.
  const holder = spawn('/bin/sh', ['-c', `exec 3>>${layout.entry}; sleep 10; echo '// injected through a handle opened earlier' >&3`],
    { uid, gid, cwd: home, env: { PATH: '/usr/bin:/bin' }, stdio: 'ignore' });
  await new Promise(resolve => setTimeout(resolve, 300));
  const service = startService(DIR);
  try {
    let answer = null;
    for (let attempt = 0; attempt < 120 && !answer; attempt++) { answer = await ping(4100); if (!answer) await new Promise(resolve => setTimeout(resolve, 250)); }
    assert.ok(answer, `the agent did not start:\n${service.output().slice(-3000)}`);
    assert.equal(answer.data.ok, true);
    assert.equal(answer.data.version, VERSION);
    assert.match(service.output(), /INSTALL DIRECTORY TAKEN FOR ROOT: \/opt\/magnus-agent held \d+ entries that belonged to uid \d+/);

    // Everything under the install directory is root's, and nobody else may write any of it.
    assert.equal(notRoots(DIR), '');
    assert.equal(owned(DIR), '0:0 755');
    assert.equal(owned(join(DIR, 'launcher/launcher.mjs')), '0:0 644');
    assert.equal(owned(join(DIR, '.env')), '0:0 600');
    assert.equal(owned(layout.entry), '0:0 600');
    assert.equal(lstatSync(join(DIR, 'current')).uid, 0);
    const record = JSON.parse(readFileSync(join(DIR, '.magnus/install-ownership.json'), 'utf8'));
    assert.deepEqual(record.previousOwners, [uid]);
    assert.equal(record.agentVersion, VERSION);
    assert.ok(record.changed >= entries, `${record.changed} of ${entries} entries were changed`);
    assert.ok(record.copied > 1000, `${record.copied} files were replaced by copies`);
    console.log(`taken for root: ${record.changed} entries (the tree held ${entries}), ${record.copied} files replaced by fresh copies`);
    // A handle the account opened on the agent's code before the start writes into a file nothing names any more.
    await new Promise(resolve => holder.on('close', resolve));
    assert.doesNotMatch(readFileSync(layout.entry, 'utf8'), /injected through a handle/);

    // The account's own processes: nothing in the tree can be written, replaced, added or (where it was private) read.
    for (const attempt of [`echo x >> ${layout.entry}`, `echo x >> ${DIR}/launcher/launcher.mjs`, `echo x >> ${DIR}/.env`, `cat ${DIR}/.env`, `cat ${DIR}/certs/agent.key`,
      `touch ${DIR}/new-file`, `mv ${DIR}/launcher ${DIR}/launcher.old`, `rm ${DIR}/current`, `ln -sfn ${home} ${DIR}/current`, `touch ${DIR}/versions/x`, `echo x >> ${DIR}/launcher/shared.js`,
      `chmod 777 ${DIR}/launcher/launcher.mjs`])
      assert.equal(accountCan(attempt), false, `the account can still: ${attempt}`);

    // Nothing outside the tree changed. The account's file that had a second name in the tree is still
    // the account's, with its mode and content; the name in the tree is now a copy of root's own.
    for (const [path, before] of Object.entries(outsideBefore)) assert.equal(owned(path), before, `${path} changed`);
    assert.equal(statSync('/srv/outside/shared.js').nlink, 1);
    assert.equal(readFileSync('/srv/outside/shared.js', 'utf8'), '// shared with the account\n');
    assert.equal(accountCan('echo "// changed by the account" >> /srv/outside/shared.js'), true);
    assert.equal(readFileSync(join(DIR, 'launcher/shared.js'), 'utf8'), '// shared with the account\n');
    assert.equal(owned(join(DIR, 'launcher/shared.js')), '0:0 644');
    assert.equal(lstatSync(join(DIR, 'linked')).isSymbolicLink(), true);
    assert.equal(readFileSync('/srv/outside/trusted/notes.txt', 'utf8'), 'root keeps this\n');
  } finally {
    service.child.kill('SIGTERM');
    await Promise.race([service.exited, new Promise(resolve => setTimeout(resolve, 45_000))]);
    service.child.kill('SIGKILL');
  }
});

test('afterwards check reports a tree that is root\'s alone, and when it was taken', () => {
  const result = spawnSync('/usr/local/bin/node', [layout.entry, 'check', '--json'], { cwd: '/', encoding: 'utf8', env: { PATH: '/usr/local/bin:/usr/bin:/bin', AGENT_INSTALL_DIR: DIR } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.installDirectory.state, 'root-owned');
  assert.equal(report.installDirectory.problems, 0);
  assert.deepEqual(report.installDirectory.previousOwners, [uid]);
  assert.deepEqual(report.notes, []);
});

test('a second start finds nothing to take', async () => {
  const before = readFileSync(join(DIR, '.magnus/install-ownership.json'), 'utf8');
  const service = startService(DIR);
  try {
    let answer = null;
    for (let attempt = 0; attempt < 120 && !answer; attempt++) { answer = await ping(4100); if (!answer) await new Promise(resolve => setTimeout(resolve, 250)); }
    assert.ok(answer, service.output().slice(-2000));
    assert.doesNotMatch(service.output(), /INSTALL DIRECTORY TAKEN/);
    assert.equal(readFileSync(join(DIR, '.magnus/install-ownership.json'), 'utf8'), before);
  } finally {
    service.child.kill('SIGTERM');
    await Promise.race([service.exited, new Promise(resolve => setTimeout(resolve, 45_000))]);
    service.child.kill('SIGKILL');
  }
});

test('the agent never changes a directory above its own: it refuses to start there, names the fix and leaves the tree alone', () => {
  sh(`mkdir -p /srv/apps && chown ${ACCOUNT}:${ACCOUNT} /srv/apps`);
  const dir = '/srv/apps/magnus-agent';
  mkdirSync(dir);
  const other = layOut(dir, 4101);
  const result = spawnSync('/usr/local/bin/node', [other.entry, 'start'], { cwd: dir, encoding: 'utf8', timeout: 60_000, env: { PATH: '/usr/local/bin:/usr/bin:/bin', AGENT_INSTALL_DIR: dir } });
  assert.notEqual(result.status, 0);
  const output = result.stdout + result.stderr;
  assert.match(output, /\/srv\/apps belongs to uid \d+, which can replace everything below it/);
  assert.match(output, /Fix \(the agent never changes anything outside its install directory\): sudo chown -h root:root '\/srv\/apps' && sudo chmod go-w '\/srv\/apps'/);
  assert.match(output, /Fix: sudo chown -R -h root:root '\/srv\/apps\/magnus-agent' && sudo chmod -R go-w '\/srv\/apps\/magnus-agent'/);
  assert.equal(owned('/srv/apps').startsWith(`${uid}:${gid}`), true);
  assert.equal(owned(dir).startsWith(`${uid}:${gid}`), true);
  assert.equal(owned(other.entry).startsWith(`${uid}:${gid}`), true);
  const check = spawnSync('/usr/local/bin/node', [other.entry, 'check', '--json'], { cwd: '/', encoding: 'utf8', env: { PATH: '/usr/local/bin:/usr/bin:/bin', AGENT_INSTALL_DIR: dir } });
  assert.equal(check.status, 1);
  assert.equal(JSON.parse(check.stdout).installDirectory.state, 'refused');
});

test('with MAGNUS_AGENT_INSTALL_OWNERSHIP=refuse the agent stops with the recursive fix instead, and that fix is enough', () => {
  const dir = '/opt/magnus-agent-refuse';
  mkdirSync(dir);
  const other = layOut(dir, 4102);
  const env = { PATH: '/usr/local/bin:/usr/bin:/bin', AGENT_INSTALL_DIR: dir, MAGNUS_AGENT_INSTALL_OWNERSHIP: 'refuse' };
  const result = spawnSync('/usr/local/bin/node', [other.entry, 'start'], { cwd: dir, encoding: 'utf8', timeout: 60_000, env });
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /entries under \/opt\/magnus-agent-refuse are not root's alone/);
  assert.equal(owned(other.entry).startsWith(`${uid}:${gid}`), true);
  // The line it printed, run by an operator, leaves nothing for the check to find.
  sh(`chown -R -h root:root '${dir}' && chmod -R go-w '${dir}'`);
  const check = spawnSync('/usr/local/bin/node', [other.entry, 'check', '--json'], { cwd: '/', encoding: 'utf8', env });
  assert.equal(check.status, 0, check.stdout + check.stderr);
  assert.equal(JSON.parse(check.stdout).installDirectory.state, 'root-owned');
});

test('the cost of the walk on an installed tree', async () => {
  const { inspectInstallDirectory, takeInstallOwnership } = await import(join(layout.packageDirectory, 'dist/install-trust.js'));
  const dir = '/opt/magnus-agent-measure';
  mkdirSync(dir);
  layOut(dir, 4103);
  // Two installed versions, as a node keeps after an upgrade.
  cpSync(join(dir, 'versions', VERSION), join(dir, 'versions/0.0.0-previous'), { recursive: true, verbatimSymlinks: true });
  sh(`chown -R -h ${ACCOUNT}:${ACCOUNT} ${dir}`);
  const time = action => { const started = process.hrtime.bigint(); const value = action(); return [value, Number(process.hrtime.bigint() - started) / 1e6]; };
  const [before, inspectForeign] = time(() => inspectInstallDirectory(dir));
  const [taken, take] = time(() => takeInstallOwnership(dir));
  const [after, inspectClean] = time(() => inspectInstallDirectory(dir));
  assert.equal(after.treeProblems, 0);
  assert.equal(taken.failed.length, 0);
  assert.equal(notRoots(dir), '');
  console.log(`walk cost: ${before.entries} entries; check ${inspectForeign.toFixed(0)} ms before and ${inspectClean.toFixed(0)} ms after; taking ownership of ${taken.changed} entries ${take.toFixed(0)} ms`);
  assert.ok(inspectClean < 5000 && take < 30_000);
  assert.ok(readdirSync(dir).length > 5);
  chmodSync(dir, 0o755);
});
