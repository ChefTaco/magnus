import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { managedExecution } from '../security/managed-context.js';
import { agentPrivileged } from '../privileged.js';
import { ExecutionSupervisor, supervisorNodeBinary } from './execution-supervisor.js';

/** Includes npm, release discovery and the final App Server inspection in one cgroup. */
export async function runCodexUpdateWorker(target: { user: string; home: string; codexHome: string; bin: string | null },
  request: { version?: string | undefined; integrity?: string | undefined } = {}): Promise<string> {
  if (!agentPrivileged() || process.env['MAGNUS_EXECUTION_SUPERVISOR_ENABLED'] !== 'true')
    throw new Error('Codex updates require privileged mode and MAGNUS_EXECUTION_SUPERVISOR_ENABLED=true');
  const context = managedExecution.getStore();
  const identity = context ? `${context.commandId}:${context.requestSha256}` : randomUUID();
  // The worker has none of the agent's environment: what it needs to know is handed over by name.
  const requireSignatures = (process.env['MAGNUS_AGENT_UPGRADE_REQUIRE_PROVENANCE'] ?? 'true').trim().toLowerCase() !== 'false';
  const commandId = `codex-update-${createHash('sha256').update(identity).digest('hex')}`;
  // The supervisor's unregistered worker uses a shell: the command is a shell
  // string (quoted here) and the worker quotes each argument itself.
  const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
  const worker = join(dirname(fileURLToPath(import.meta.url)), 'codex-update-worker.js');
  const observation = await new ExecutionSupervisor().run({
    commandId,
    command: quote(supervisorNodeBinary()),
    args: [worker],
    timeoutSeconds: 780,
    ...(context?.coordination ? { coordination: context.coordination } : {}),
    environment: {
      HOME: target.home,
      CODEX_USER: target.user,
      CODEX_HOME: target.codexHome,
      ...(target.bin ? { CODEX_BIN: target.bin } : {}),
      ...(request.version ? { CODEX_UPDATE_VERSION: request.version } : {}),
      ...(request.integrity ? { CODEX_UPDATE_INTEGRITY: request.integrity } : {}),
      ...(requireSignatures ? {} : { CODEX_UPDATE_REQUIRE_SIGNATURES: 'false' }),
    },
  });
  if (observation.state !== 'completed' || observation.evidence.groupEmpty !== true || !observation.result)
    throw new Error('Codex update completion is uncertain; inspect the original managed receipt before retrying');
  if (observation.result.exitCode !== 0)
    throw new Error(`Codex update worker failed (exit ${observation.result.exitCode}): ${observation.result.stderr.slice(-1000)}`);
  return observation.result.stdout;
}
