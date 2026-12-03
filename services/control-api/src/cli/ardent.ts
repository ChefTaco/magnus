/**
 * `magnus-server ardent hivemem adopt`: put a profile's existing HiveMem identity under credential
 * renewal. `magnus-server ardent hivemem operator`: print the operator string HiveMem knows Magnus by.
 */
import { UsageError } from './args.js';

export const ARDENT_USAGE = `Usage: magnus-server ardent hivemem adopt NODE PROFILE --agent ID --workspace ID --expires-at TIME
                                           [--issued-at TIME] [--dry-run] [--env-file FILE]
       magnus-server ardent hivemem operator [--env-file FILE]

operator: prints the operator string HiveMem records Magnus's credential
operations under, and nothing else: Magnus asks HiveMem (GET v1/auth/me) with its
own HiveMem settings. A HiveMem administrator names exactly this string when
assigning Magnus as operator of record of an agent. It is an identifier, not a
credential.

adopt: Magnus renews the HiveMem credential of every Ardent profile it enrolled
(New Agent, Enable HiveMem). A profile that already had a HiveMem agent keeps
that agent, with its memories; this records it so the same renewal job keeps
its credential ahead of the deadline. The identity is not changed.

Before recording anything the command checks that
  - NODE (name, host name or id) is managed and has the Ardent profile PROFILE;
  - the profile reports HiveMem ready with exactly this agent and workspace;
  - Magnus does not already renew the profile as another identity, or this
    identity for another profile (the same identity again changes nothing and
    prints the current record);
  - HiveMem, asked with Magnus's own HiveMem settings, advertises
    actor_credential_renewal and actor_credential_assignment (HiveMem 1.15.0
    or later).

First a HiveMem administrator assigns Magnus as operator of record of the
agent, naming Magnus's operator string. The command prints that string and the
assign request for this agent (--dry-run does too, before anything is
recorded); it cannot see whether the assignment was made. Without it the first
renewal fails, raises a notification and is retried, and the profile keeps its
credential.

A renewal asks for the permissions memories:read, memories:write,
sessions:read and sessions:write and names the agent "Ardent PROFILE on NODE".
HiveMem refuses a renewal that would add a permission the agent does not hold,
or one that Magnus's own HiveMem identity does not hold.

Options:
  --agent ID            The HiveMem agent id the profile uses
  --workspace ID        The HiveMem workspace the agent works in
  --expires-at TIME     When the credential the profile holds now expires (ISO 8601 with
                        a zone, such as 2027-01-02T03:04:05Z). The first renewal is due
                        halfway between --issued-at and this time.
  --issued-at TIME      When that credential was issued (default: now)
  --dry-run             Check everything, show what would be recorded, record nothing
  --env-file FILE       The server's env file (database and HiveMem settings)

Exit status: 0 adopted, already adopted, a passing dry run or the operator string
printed; 1 refused or not available; 2 usage.`;

export interface ArdentAdoptOptions {
  node: string;
  profile: string;
  agentId: string;
  workspaceId: string;
  expiresAt: string;
  issuedAt?: string;
  dryRun: boolean;
}

export function parseArdentArgs(args: readonly string[]): ArdentAdoptOptions | 'operator' | 'help' {
  if (args.length === 0 || args.some(arg => arg === '--help' || arg === '-h') || args[0] === 'help') return 'help';
  const [group, action, ...rest] = args;
  if (group === 'hivemem' && action === 'operator') {
    if (rest.length) throw new UsageError('ardent hivemem operator takes no arguments');
    return 'operator';
  }
  if (group !== 'hivemem' || action !== 'adopt')
    throw new UsageError(`unknown ardent subcommand "${[group, action].filter(Boolean).join(' ')}" (use: ardent hivemem adopt, ardent hivemem operator)`);
  const positional: string[] = [];
  const named: Record<string, string> = {};
  let dryRun = false;
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index]!;
    const [name, inline] = arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    if (name === '--dry-run') { dryRun = true; continue; }
    if (['--agent', '--workspace', '--expires-at', '--issued-at'].includes(name)) {
      const value = inline ?? rest[++index];
      if (!value || value.startsWith('--')) throw new UsageError(`${name} requires a value`);
      if (named[name] !== undefined) throw new UsageError(`${name} given twice`);
      named[name] = value;
    } else if (name.startsWith('-')) throw new UsageError(`unknown option ${name}`);
    else positional.push(arg);
  }
  if (positional.length !== 2) throw new UsageError('ardent hivemem adopt takes NODE and PROFILE');
  for (const required of ['--agent', '--workspace', '--expires-at']) if (named[required] === undefined) throw new UsageError(`ardent hivemem adopt needs ${required}`);
  return { node: positional[0]!, profile: positional[1]!, agentId: named['--agent']!, workspaceId: named['--workspace']!, expiresAt: named['--expires-at']!,
    ...(named['--issued-at'] === undefined ? {} : { issuedAt: named['--issued-at'] }), dryRun };
}

type Adopt = typeof import('../services/ardent-hivemem-adopt.js');

/** Runs the command. `adopt` and `operator` are replaceable in tests. */
export async function commandArdent(args: readonly string[], out: (line: string) => void = line => console.log(line),
  adopt?: Adopt['adoptArdentHiveMemIdentity'], operator?: () => Promise<string>): Promise<number> {
  let options: ReturnType<typeof parseArdentArgs>;
  try { options = parseArdentArgs(args); }
  catch (error) {
    if (!(error instanceof UsageError)) throw error;
    out(`magnus-server ardent: ${error.message}`);
    out('Run `magnus-server ardent --help` for usage.');
    return 2;
  }
  if (options === 'help') { out(ARDENT_USAGE); return 0; }
  const service = await import('../services/ardent-hivemem-adopt.js');
  try {
    if (options === 'operator') {
      // The string alone, so it can be pasted or captured as it is.
      out(await (operator ?? service.ardentHiveMemOperatorOfMagnus)());
      return 0;
    }
    const result = await (adopt ?? service.adoptArdentHiveMemIdentity)({ ...options, actorId: 'system:magnus-server-cli' });
    const subject = `profile ${result.profile} on ${result.node.name}: HiveMem agent ${result.agentId} in workspace ${result.workspaceId}`;
    out(result.outcome === 'adopted' ? `Adopted ${subject}.`
      : result.outcome === 'already-adopted' ? `Already under renewal, nothing changed: ${subject}.`
        : `Dry run, nothing recorded. Would adopt ${subject}.`);
    out(`  credential issued   ${result.issuedAt}`);
    out(`  credential expires  ${result.expiresAt}`);
    out(`  next renewal        ${result.nextRenewalAt}`);
    out('');
    out('Magnus renews this credential only as the agent\'s operator of record in HiveMem. This command cannot see whether a');
    out('HiveMem administrator made that assignment: if not, the first renewal fails with a notification and is retried.');
    if (result.operatorId) {
      out(`Magnus's operator string in HiveMem: ${result.operatorId}`);
      out('The assign request a HiveMem administrator sends (POST v1/actor-credentials/<new operation id>):');
      out(`  ${JSON.stringify({ action: 'assign', agent_id: result.agentId, operator: result.operatorId, workspace_id: result.workspaceId })}`);
    } else {
      out('HiveMem did not say which operator string Magnus has (GET v1/auth/me, credential_operator).');
      out(result.operator);
    }
    return 0;
  } catch (error) {
    if (!(error instanceof service.ArdentHiveMemAdoptRefused)) throw error;
    out(`magnus-server ardent: ${error.code}: ${error.message}`);
    if (error.remedy) out(`  ${error.remedy}`);
    if (options !== 'operator') out('Nothing was recorded.');
    return 1;
  }
}
