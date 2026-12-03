// Upgrade test for the agent's install directory. It installs the packed agent the way a node
// does, then, as root in a throwaway container, lays it out as older installers left it (the
// whole tree owned by the account that ran them), starts the agent through its launcher and
// checks what the start did (scripts/fixtures/agent-install-ownership-container.mjs).
//
//   npm run build -w @hivemagnus/magnus-contracts -w @hivemagnus/magnus-agent
//   npm run test:agent-install-ownership
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { installPackedAgent, pack } from './check-packed-agent.mjs';

const { values } = parseArgs({ options: { image: { type: 'string',
  default: 'node:24.22.3-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54' } } });
if (!/^node:(?:24\.22\.3|26\.13\.1)-bookworm-slim(?:@sha256:[a-f0-9]{64})?$/.test(values.image)) throw new Error('Use a supported pinned Node image');
const root = resolve(import.meta.dirname, '..');
for (const workspace of ['agent', 'contracts']) {
  if (!existsSync(join(root, 'packages', workspace, 'dist'))) throw new Error(`Build packages/${workspace} first (npm run build -w @hivemagnus/magnus-${workspace})`);
}
const work = mkdtempSync(join(tmpdir(), 'magnus-install-ownership-'));
try {
  // The installed package with its locked production dependencies, as `npm ci` leaves it on a node.
  await installPackedAgent(pack(join(root, 'packages/agent'), work), pack(join(root, 'packages/contracts'), work),
    candidate => { cpSync(candidate, join(work, 'package'), { recursive: true, verbatimSymlinks: true }); });
  execFileSync('chmod', ['-R', 'a+rX', work]);
  // Root in the container keeps only what a root agent needs: switching accounts and its ordinary
  // authority over files. No network, and the container is removed afterwards.
  execFileSync('docker', ['run', '--rm', '--network', 'none', '--cap-drop', 'ALL',
    ...['SETUID', 'SETGID', 'CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'KILL'].flatMap(capability => ['--cap-add', capability]),
    '--security-opt', 'no-new-privileges', '--pids-limit', '512', '--memory', '2g', '--workdir', '/',
    '-v', `${join(work, 'package')}:/install-source/package:ro`, '-v', `${join(root, 'scripts/fixtures')}:/fixture:ro`,
    values.image, '/usr/local/bin/node', '--test', '--test-reporter=spec', '/fixture/agent-install-ownership-container.mjs'],
  { timeout: 600_000, stdio: 'inherit' });
} finally { rmSync(work, { recursive: true, force: true }); }
