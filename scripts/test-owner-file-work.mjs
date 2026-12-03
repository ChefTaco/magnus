// Privilege test for the agent's file work in another account's home. It runs the built agent
// as root in a throwaway container, with an ordinary account that tries to redirect root's
// reads and writes with links (scripts/fixtures/owner-file-work-container.mjs).
//
//   npm run build -w @hivemagnus/magnus-contracts -w @hivemagnus/magnus-agent
//   npm run test:owner-file-work
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { image: { type: 'string',
  default: 'node:24.22.3-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54' } } });
if (!/^node:(?:24\.22\.3|26\.13\.1)-bookworm-slim(?:@sha256:[a-f0-9]{64})?$/.test(values.image)) throw new Error('Use a supported pinned Node image');
const root = resolve(import.meta.dirname, '..');
for (const workspace of ['agent', 'contracts']) {
  if (!existsSync(join(root, 'packages', workspace, 'dist'))) throw new Error(`Build packages/${workspace} first (npm run build -w @hivemagnus/magnus-${workspace})`);
}
const mounts = [
  [join(root, 'scripts/fixtures'), '/fixture'],
  [join(root, 'node_modules'), '/source/node_modules'],
  ...['agent', 'contracts'].flatMap(workspace => [
    [join(root, 'packages', workspace, 'dist'), `/source/packages/${workspace}/dist`],
    [join(root, 'packages', workspace, 'package.json'), `/source/packages/${workspace}/package.json`],
  ]),
].flatMap(([from, to]) => ['-v', `${from}:${to}:ro`]);
// Root in the container keeps only what a root agent needs for this: switching to the account
// and its ordinary authority over files. No network, and the container is removed afterwards.
execFileSync('docker', ['run', '--rm', '--network', 'none', '--cap-drop', 'ALL',
  ...['SETUID', 'SETGID', 'CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'KILL'].flatMap(capability => ['--cap-add', capability]),
  '--security-opt', 'no-new-privileges', '--pids-limit', '256', '--memory', '1g',
  '--env', 'AGENT_INSTALL_DIR=/opt/magnus-agent', '--workdir', '/',
  ...mounts, values.image, '/usr/local/bin/node', '--test', '--test-reporter=spec', '/fixture/owner-file-work-container.mjs'],
{ timeout: 300_000, stdio: 'inherit' });
