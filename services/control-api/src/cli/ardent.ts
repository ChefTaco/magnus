/**
 * `magnus-server ardent hivemem adopt`: put a profile's existing HiveMem identity under credential
 * renewal. `recover`: put an adopted identity back under renewal after its credential was reissued
 * by hand. `operator`: print the operator string HiveMem knows Magnus by.
 */
import { UsageError } from './args.js';

export const ARDENT_USAGE = `Usage: magnus-server ardent hivemem adopt NODE PROFILE --agent ID --workspace ID --expires-at TIME
                                           [--issued-at TIME] [--dry-run] [--env-file FILE]
       magnus-server ardent hivemem recover NODE PROFILE --expires-at TIME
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

recover: for an adopted identity whose renewal stopped: it is held for recovery
(HiveMem refused a renewal for good and Magnus cannot tell whether a credential
was issued) or its credential expired. Adopting it again changes nothing and
says so. First a HiveMem administrator reissues the agent's credential and it
is delivered to the profile; then recover records that credential's deadline
and lets the renewal job take the same agent and workspace up again. It takes
the identity from the record, runs the same checks as adopt against it, and
refuses when there is no record, when the profile now uses another identity,
when Magnus enrolled the identity itself (use Enable HiveMem for those) or
while a renewal is in progress. After a hold, or when a prepared renewal
request is abandoned, the first renewal runs at once instead of at half-life,
so a credential that only works because of a grace period is replaced or the
failure shows within minutes.

Options:
  --agent ID            The HiveMem agent id the profile uses
  --workspace ID        The HiveMem workspace the agent works in
  --expires-at TIME     When the credential the profile holds now expires (ISO 8601 with
                        a zone, such as 2027-01-02T03:04:05Z). The first renewal is due
                        halfway between --issued-at and this time.
  --issued-at TIME      When that credential was issued (default: now)
  --dry-run             Check everything, show what would be recorded, record nothing
  --env-file FILE       The server's env file (database and HiveMem settings)

recover takes --expires-at, --issued-at, --dry-run and --env-file, with the same
meaning; the agent and workspace come from the record.

Exit status: 0 adopted, recovered, already adopted and renewing, a passing dry run
or the operator string printed; 1 refused, not available, or already adopted but
held for recovery or expired (nothing changed: run recover); 2 usage.`;

export interface ArdentAdoptOptions {
  node: string;
  profile: string;
  agentId: string;
  workspaceId: string;
  expiresAt: string;
  issuedAt?: string;
  dryRun: boolean;
}

export interface ArdentRecoverOptions {
  recover: true;
  node: string;
  profile: string;
  expiresAt: string;
  issuedAt?: string;
  dryRun: boolean;
}

export function parseArdentArgs(args: readonly string[]): ArdentAdoptOptions | ArdentRecoverOptions | 'operator' | 'help' {
  if (args.length === 0 || args.some(arg => arg === '--help' || arg === '-h') || args[0] === 'help') return 'help';
  const [group, action, ...rest] = args;
  if (group === 'hivemem' && action === 'operator') {
    if (rest.length) throw new UsageError('ardent hivemem operator takes no arguments');
    return 'operator';
  }
  if (group !== 'hivemem' || (action !== 'adopt' && action !== 'recover'))
    throw new UsageError(`unknown ardent subcommand "${[group, action].filter(Boolean).join(' ')}" (use: ardent hivemem adopt, ardent hivemem recover, ardent hivemem operator)`);
  // The identity of a recovery comes from the record, so it cannot be aimed at another one.
  const valued = action === 'adopt' ? ['--agent', '--workspace', '--expires-at', '--issued-at'] : ['--expires-at', '--issued-at'];
  const positional: string[] = [];
  const named: Record<string, string> = {};
  let dryRun = false;
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index]!;
    const [name, inline] = arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    if (name === '--dry-run') { dryRun = true; continue; }
    if (valued.includes(name)) {
      const value = inline ?? rest[++index];
      if (!value || value.startsWith('--')) throw new UsageError(`${name} requires a value`);
      if (named[name] !== undefined) throw new UsageError(`${name} given twice`);
      named[name] = value;
    } else if (action === 'recover' && (name === '--agent' || name === '--workspace'))
      throw new UsageError(`ardent hivemem recover takes no ${name}: it recovers the identity on record`);
    else if (name.startsWith('-')) throw new UsageError(`unknown option ${name}`);
    else positional.push(arg);
  }
  if (positional.length !== 2) throw new UsageError(`ardent hivemem ${action} takes NODE and PROFILE`);
  for (const required of valued.filter(name => name !== '--issued-at')) if (named[required] === undefined) throw new UsageError(`ardent hivemem ${action} needs ${required}`);
  if (action === 'recover') return { recover: true, node: positional[0]!, profile: positional[1]!, expiresAt: named['--expires-at']!,
    ...(named['--issued-at'] === undefined ? {} : { issuedAt: named['--issued-at'] }), dryRun };
  return { node: positional[0]!, profile: positional[1]!, agentId: named['--agent']!, workspaceId: named['--workspace']!, expiresAt: named['--expires-at']!,
    ...(named['--issued-at'] === undefined ? {} : { issuedAt: named['--issued-at'] }), dryRun };
}

type Adopt = typeof import('../services/ardent-hivemem-adopt.js');

const STATE_WORDS = { ok: 'running', 'renewal-failing': 'failing', expired: 'stopped (the credential expired)', 'recovery-required': 'held for recovery' } as const;

/** Runs the command. `adopt`, `operator` and `recover` are replaceable in tests. */
export async function commandArdent(args: readonly string[], out: (line: string) => void = line => console.log(line),
  adopt?: Adopt['adoptArdentHiveMemIdentity'], operator?: () => Promise<string>, recover?: Adopt['recoverArdentHiveMemIdentity']): Promise<number> {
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
    if ('recover' in options) {
      const { recover: _recover, ...input } = options;
      const result = await (recover ?? service.recoverArdentHiveMemIdentity)({ ...input, actorId: 'system:magnus-server-cli' });
      const subject = `profile ${result.profile} on ${result.node.name}: HiveMem agent ${result.agentId} in workspace ${result.workspaceId}`;
      out(result.outcome === 'recovered' ? `Recovered ${subject}. It is under renewal again.` : `Dry run, nothing changed. Would recover ${subject}.`);
      out(`  was                 ${STATE_WORDS[result.previous.state]}, recorded deadline ${result.previous.expiresAt}, ${result.previous.failures} failed attempt(s)`
        + (result.previous.pendingRequest ? ', one prepared renewal request (abandoned, never sent again)' : ''));
      if (result.previous.lastError) out(`  last error          ${result.previous.lastError}`);
      out(`  credential issued   ${result.issuedAt}`);
      out(`  credential expires  ${result.expiresAt}`);
      out(`  next renewal        ${result.nextRenewalAt}${result.renewsNow ? ' (at once: Magnus replaces the reissued credential with one it issued, or the failure shows within minutes)' : ''}`);
      return 0;
    }
    const result = await (adopt ?? service.adoptArdentHiveMemIdentity)({ ...options, actorId: 'system:magnus-server-cli' });
    const subject = `profile ${result.profile} on ${result.node.name}: HiveMem agent ${result.agentId} in workspace ${result.workspaceId}`;
    // The record exists but its renewal does not run (or keeps failing): say so, do not report it as fine.
    const state = result.outcome === 'already-adopted' ? result.state ?? 'ok' : 'ok';
    const stopped = state === 'recovery-required' || state === 'expired';
    out(result.outcome === 'adopted' ? `Adopted ${subject}.`
      : result.outcome === 'dry-run' ? `Dry run, nothing recorded. Would adopt ${subject}.`
        : state === 'ok' ? `Already under renewal, nothing changed: ${subject}.`
          : `Already recorded, nothing changed, and its renewal is ${STATE_WORDS[state]}: ${subject}.`);
    out(`  credential issued   ${result.issuedAt}`);
    out(`  credential expires  ${result.expiresAt}`);
    out(`  next renewal        ${stopped ? 'none until it is recovered' : result.nextRenewalAt}`);
    if (state !== 'ok') {
      if (result.lastError) out(`  last error          ${result.lastError}`);
      out('');
      out(stopped
        ? 'Adopting it again does not restart renewal. Have a HiveMem administrator reissue the credential, deliver it to the profile, then run:'
        : 'The renewal is retried by itself. If the credential was reissued by hand meanwhile, record its deadline with:');
      out(`  magnus-server ardent hivemem recover ${result.node.id} ${result.profile} --expires-at <deadline of the credential the profile holds now>`);
      return stopped ? 1 : 0;
    }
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
