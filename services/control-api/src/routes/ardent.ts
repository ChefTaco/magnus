import { Hono } from 'hono';
import type { AppVariables } from '../types/index.js';
import type { Context, Next } from 'hono';
import { authMiddleware, getUser } from '../middleware/auth.js';
import { HttpError } from '../middleware/error-handler.js';
import { logAuditEvent } from '../services/audit-service.js';
import { actingOathweaveLink, watchOathweaveStream } from '../middleware/oathweave.js';
import { getArdentAgentOperation, resumeArdentAgentOperation, startArdentAgentDeploy, startArdentHiveMemEnable, startArdentModelCredentialSet, type ArdentOperationActor } from '../services/ardent-agent-deploy.js';
import { ardentAcceptsExecution, ardentStudioAgentAt, getArdentContextAdoption, getArdentContextRelease, getArdentInstallation, getArdentProfileResource, getArdentProfileText, listArdentInstallations, performArdentAction, requireArdentProfileCapability, requireArdentStudioAgent, streamArdentProfileResource } from '../services/ardent-service.js';
import { AgentResponseError, managedCommandOf } from '../sdk/node-api-client.js';
import { ardentOwnerBlock, reconcileArdentCommandOwner } from '../services/ardent-command-owner.js';
import { HTTPError } from 'ky';
import { z } from 'zod';
import { executionHeaders, parseExecutionContext, readExecutionHeader, type ExecutionContext } from '@hivemagnus/hive-common/execution';
import { traceHeaders } from '../middleware/tracing.js';
import { ARDENT_CONTENT_HEADER_PATTERNS, ARDENT_IF_RANGE_PATTERN, ARDENT_RANGE_PATTERN, ARDENT_TASK_FILTER_QUERY, ardentArtifactImportSchema, ardentCredentialReloadSchema, ardentTaskQueryNeedsFilters, ardentMediaType, ardentTaskRecoveryDecisionSchema,
  ardentTraceHeaders, type ArdentRuntimeGate } from '@hivemagnus/magnus-contracts';
import { ARDENT_LUCENT_ACTIONS, ARDENT_LUCENT_READ_PATTERN, ardentLucentActionBodies, ardentLucentReadQuery, ardentLucentReviewSchema, ardentLucentModeSchema, ardentLucentRollbackSchema, ardentLucentChallengeSchema, ardentLucentFeedbackSchema } from '@hivemagnus/magnus-contracts';
import { ARDENT_STUDIO_CAPABILITY, ArdentCommandReconcileSchema, ArdentContextAdoptionInputSchema, ardentConfigEditSchema, ardentConfigFileSchema, ardentDevelopmentNoteSchema, ardentIdentityEditSchema, ardentMissionSubmitSchema, ardentPreviewSubmitSchema, ardentSessionOpenSchema, ardentSkillEditSchema, ardentSkillInstallSchema } from '@hivemagnus/magnus-contracts';
import { classifyServiceConfigEdit } from '../services/ardent-config-allowlist.js';
import { fetchArdentSkillRelease } from '../services/ardent-hiveskills.js';
import { exportArdentAgentDefinition, installArdentAgentDefinition, validateArdentAgentDefinition } from '../services/ardent-agent-definition.js';
import { dependencyReport } from '../services/discovery.js';

export const ardentRouter = new Hono<AppVariables>();
ardentRouter.use('*', authMiddleware);

/**
 * ADMIN people, plus a linked Ardent service identity. Authentication already
 * confines a service to the bridge routes; the handlers below narrow it further
 * (read resources, the session, task, mission, preview and note actions, and
 * identity, skill, skill installation and limited configuration changes) and
 * require a person's delegated token for previews and notes, and an ADMIN's to
 * read configuration or change agents.
 */
async function requireArdentAccess(c: Context<AppVariables>, next: Next): Promise<void> {
  const user = getUser(c);
  if (user.service?.kind !== 'ardent' && user.role !== 'ADMIN') throw new HttpError(403, 'FORBIDDEN', 'Requires one of: ADMIN');
  await next();
}
ardentRouter.use('*', requireArdentAccess);

/**
 * Deprecated. The header a service used to name the person it acts for. The caller writes it
 * itself, so it is ignored unless MAGNUS_ARDENT_ACTING_SUBJECT_HEADER=legacy.
 */
export const ACTING_SUBJECT_HEADER = 'x-acting-subject';

/**
 * Whether the deprecated x-acting-subject header still names the acting person. Off unless the
 * setting is exactly `legacy`; meant only for the upgrade from a service that cannot exchange
 * tokens yet, and removed in the release after this one.
 */
export function legacyActingSubjectHeader(): boolean {
  return process.env['MAGNUS_ARDENT_ACTING_SUBJECT_HEADER'] === 'legacy';
}

/** How a service proves the person now. Worded so the log redactor leaves it readable. */
const DELEGATION_HINT = `(Oathweave RFC 8693 exchange for audience magnus); the ${ACTING_SUBJECT_HEADER} header is no longer read`;

/**
 * Who the audit names. A person acts as themself. A service acts as itself, with its own reach
 * and nothing more, or for the person whose token it presents: a token Oathweave minted by token
 * exchange, which names the person and the service and which authentication mapped through the
 * person's own link (`service.person`). Both are recorded. `requireAdmin` needs that person to
 * hold ADMIN; `requireSubject` needs a person of any role. Nothing the service writes itself
 * (a header, a body field) ever names the person.
 */
export function ardentActor(c: Context<AppVariables>, requireAdmin: boolean, requireSubject = requireAdmin): ArdentOperationActor {
  const user = getUser(c);
  if (!user.service) {
    if (requireAdmin && user.role !== 'ADMIN') throw new HttpError(403, 'FORBIDDEN', 'Requires one of: ADMIN');
    return { actorId: user.userId, details: {} };
  }
  const person = user.service.person;
  if (person) {
    if (requireAdmin && person.role !== 'ADMIN') throw new HttpError(403, 'ACTING_ADMIN_REQUIRED', 'The acting person is not a Magnus ADMIN');
    return { actorId: person.localUserId, details: { serviceActor: user.userId, serviceClientId: user.service.clientId, actingSubject: person.subject, actingProof: 'token-exchange' } };
  }
  if (legacyActingSubjectHeader()) return legacyHeaderActor(c, user, requireAdmin, requireSubject);
  if (requireAdmin) throw new HttpError(403, 'ACTING_ADMIN_REQUIRED', `This change needs the delegated Oathweave token of a linked Magnus ADMIN ${DELEGATION_HINT}`);
  if (requireSubject) throw new HttpError(403, 'ACTING_SUBJECT_REQUIRED', `This action needs the delegated Oathweave token of the linked person it is for ${DELEGATION_HINT}`);
  return { actorId: user.userId, details: { serviceClientId: user.service.clientId } };
}

/** The pre-exchange behaviour, kept for one release behind MAGNUS_ARDENT_ACTING_SUBJECT_HEADER=legacy. */
function legacyHeaderActor(c: Context<AppVariables>, user: ReturnType<typeof getUser>, requireAdmin: boolean, requireSubject: boolean): ArdentOperationActor {
  const service = user.service!;
  const subject = c.req.header(ACTING_SUBJECT_HEADER);
  if (subject === undefined) {
    if (requireAdmin) throw new HttpError(403, 'ACTING_ADMIN_REQUIRED', `This change needs ${ACTING_SUBJECT_HEADER} naming a linked Magnus ADMIN`);
    if (requireSubject) throw new HttpError(403, 'ACTING_SUBJECT_REQUIRED', `This action needs ${ACTING_SUBJECT_HEADER} naming the linked person it is for`);
    return { actorId: user.userId, details: { serviceClientId: service.clientId } };
  }
  const link = actingOathweaveLink(service.issuer, subject);
  if (!link) throw new HttpError(403, 'ACTING_SUBJECT_UNLINKED', `${ACTING_SUBJECT_HEADER} must name a person with one Magnus link on the same issuer`);
  if (requireAdmin && link.role !== 'ADMIN') throw new HttpError(403, 'ACTING_ADMIN_REQUIRED', 'The acting person is not a Magnus ADMIN');
  return { actorId: link.localUserId, details: { serviceActor: user.userId, serviceClientId: service.clientId, actingSubject: subject, actingProof: 'unverified-header' } };
}

/**
 * Profile reads a service identity may make. Configuration needs an ADMIN's delegated token, as it
 * needs ADMIN of a person; providers, channels, peers and histories stay with ADMIN people.
 */
const SERVICE_READ = /^(?:status|profile|config|skills|memory\/status|sessions|sessions\/[0-9a-f-]{36}\/messages|tasks|tasks\/[0-9a-f-]{36}(?:\/events|\/artifacts|\/recovery|\/lineage)?|artifacts\/[a-f0-9]{64}\/(?:manifest|manifest\/v2|renditions)|artifacts\/imports(?:\/[a-f0-9]{32})?|development|identity\/(?:soul|identity))$/;
const SERVICE_ACTIONS = new Set(['session-open', 'task-submit', 'task-cancel', 'mission-submit', 'task-pause', 'task-resume', 'preview-submit', 'development-note', 'identity-save', 'skill-set', 'config-save', 'skill-install', 'task-recovery', 'artifact-import', ...ARDENT_LUCENT_ACTIONS]);
/** Lucent operator actions (studio 7). A service runs them only for a linked ADMIN, as it changes agents. */
const LUCENT_ACTIONS: ReadonlySet<string> = new Set(ARDENT_LUCENT_ACTIONS);
/** Service actions that must name the person they are for. */
const SERVICE_SUBJECT_ACTIONS = new Set(['preview-submit', 'development-note']);
/** Service actions that change an agent, which need an acting ADMIN like New Agent does. */
const SERVICE_ADMIN_ACTIONS = new Set(['identity-save', 'skill-set', 'config-save', 'skill-install', ...ARDENT_LUCENT_ACTIONS]);
/** Actions that carry the revision they replace. Ardent answers a stale one with 409. */
const REVISION_ACTIONS = new Set(['identity-save', 'skill-set', 'config-save']);
/** Actions and reads that Ardent 2.2.0 added, which need a node agent at studio level 2. */
const MISSION_ACTIONS = new Set(['mission-submit', 'task-pause', 'task-resume', 'preview-submit', 'development-note']);
const MISSION_READ = /^(?:tasks\/[0-9a-f-]{36}\/artifacts|artifacts\/[a-f0-9]{64}\/manifest|development)$/;
/** Reads and actions that Ardent 3.2.0 added, each with the profile capability it needs (ARDENT_RUNTIME_GATES). */
const RUNTIME_READS: ReadonlyArray<[RegExp, ArdentRuntimeGate]> = [
  [/^tasks\/[0-9a-f-]{36}\/recovery$/, 'recovery'],
  [/^tasks\/[0-9a-f-]{36}\/lineage$/, 'lineage'],
  [/^(?:artifacts\/[a-f0-9]{64}\/(?:manifest\/v2|renditions)|artifacts\/imports(?:\/[a-f0-9]{32})?)$/, 'artifact_transfer'],
];
const RUNTIME_ACTIONS: Readonly<Record<string, ArdentRuntimeGate>> = { 'task-recovery': 'recovery', 'artifact-import': 'artifact_transfer' };
/** Actions whose Ardent body takes an execution context. */
const EXECUTION_ACTIONS = new Set(['task-submit', 'mission-submit', 'preview-submit']);

/**
 * The request attribution Magnus passes on to the profile: this request's ID, the W3C trace with Magnus's span
 * as parent, and the caller's execution context (re-encoded when valid, dropped when not).
 */
function attribution(c: Context<AppVariables>, execution?: ExecutionContext): Record<string, string> {
  const requestId = (c as unknown as { get(key: string): unknown }).get('requestId');
  const traceparent = traceHeaders(c as unknown as Context)['traceparent'];
  const context = execution ?? readExecutionHeader(name => c.req.header(name));
  return ardentTraceHeaders(name => name === 'x-request-id' ? (typeof requestId === 'string' ? requestId : c.req.header(name))
    : name === 'traceparent' ? traceparent ?? c.req.header(name) : executionHeaders(context)['x-hive-execution']);
}
/** Headers when there are any, so a read without attribution calls the node exactly as before. */
const withHeaders = (headers: Record<string, string>) => Object.keys(headers).length ? headers : undefined;

/** Query parameters a profile read passes on, each with the values it may hold. */
const READ_QUERY: Record<string, RegExp> = {
  after: /^[A-Za-z0-9_-]{1,400}$/, limit: /^\d{1,3}$/, kind: /^[a-z][a-z0-9_]{0,63}$/, context: /^(?:direct|mission|preview)$/,
};
/** The task list also takes Ardent 3.4.0's filters (state, caller, since, until, the peer and scheduled contexts). */
const TASK_LIST_QUERY: Record<string, RegExp> = { ...READ_QUERY, ...ARDENT_TASK_FILTER_QUERY };
/** Ardent 3.4.0 credential actions, for ADMIN people only, on a node agent at studio level 5. */
const CREDENTIAL_ACTIONS = new Set(['peer-credential-reload', 'management-credential-rotate']);
/** What a metrics read may answer as its media type; anything else is passed on as plain text. */
const METRICS_TYPE = /^(?:application\/openmetrics-text|text\/plain)(?:;[ -~]{0,200})?$/;

/** The HTTP status the node agent or Ardent answered, when a request reached them and was refused. */
function refusedStatus(error: unknown): number | undefined {
  if (error instanceof AgentResponseError) return error.agentStatus;
  if (error instanceof HTTPError) return error.response.status;
  return undefined;
}
/** Ardent's own refusal, passed on with its status: a bad request, a missing task or session, or a finished task. */
function ardentRefusal(error: unknown): HttpError | undefined {
  const status = refusedStatus(error);
  if (status === 400 || status === 413) return new HttpError(400, 'VALIDATION_ERROR', 'Ardent rejected the request');
  if (status === 404) return new HttpError(404, 'NOT_FOUND', 'Ardent task, session or resource not found');
  if (status === 409) return new HttpError(409, 'CONFLICT', 'Ardent refused the request in the task\'s current state');
  return undefined;
}
/** Ardent's refusal of an identity, skill or configuration change: a stale revision, or a value it does not accept. */
function revisionRefusal(error: unknown): HttpError | undefined {
  const status = refusedStatus(error);
  if (status === 409) return new HttpError(409, 'CONFLICT', 'The Ardent revision changed; read it again and reapply the change');
  if (status === 400 || status === 413) {
    const detail = error instanceof AgentResponseError ? error.agentMessage : null;
    return new HttpError(400, 'VALIDATION_ERROR', `Ardent rejected the change${detail ? `: ${detail}` : ''}`.slice(0, 500));
  }
  if (status === 404) return new HttpError(404, 'NOT_FOUND', 'Ardent skill or resource not found');
  return undefined;
}
/** Ardent's refusal of a credential reload: an Ardent before 3.4.0, a peer set it does not accept, a token the service environment sets. */
function credentialRefusal(error: unknown): HttpError | undefined {
  const status = refusedStatus(error);
  const detail = error instanceof AgentResponseError ? error.agentMessage : null;
  if (status === 404) return new HttpError(404, 'NOT_FOUND', 'Credential reload needs Ardent 3.4.0 or later on this profile');
  if (status === 400) return new HttpError(400, 'VALIDATION_ERROR', 'Ardent rejected the credential reload');
  if (status === 409) return new HttpError(409, 'CONFLICT', (detail ?? 'Ardent cannot reload these credentials now').slice(0, 500));
  if (status === 422 && error instanceof AgentResponseError && error.code !== 'ARDENT_ACTION_FAILED')
    return new HttpError(422, 'INVALID_CREDENTIAL', (detail ?? 'Ardent kept the credentials in use').slice(0, 500));
  return undefined;
}
/** The node agent's refusal of a skill installation, before it changed anything. */
function skillInstallRefusal(error: unknown): HttpError | undefined {
  const status = refusedStatus(error);
  const detail = error instanceof AgentResponseError ? error.agentMessage : null;
  if (status === 409) return new HttpError(409, 'SKILL_CONFLICT', (detail ?? 'The profile has a skill of that name that Magnus did not install').slice(0, 500));
  if (status === 400 || status === 413) return new HttpError(422, 'SKILL_ARCHIVE_INVALID', (detail ?? 'The node agent refused the skill archive').slice(0, 500));
  return undefined;
}

const id = (value: string | undefined) => {
  if (!value || !/^[A-Za-z0-9._-]{1,128}$/.test(value)) throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid Ardent node or profile');
  return value;
};

ardentRouter.get('/installations', async c => c.json({ success: true, data: await listArdentInstallations() }));
ardentRouter.get('/installations/:nodeId', async c => c.json({ success: true, data: await getArdentInstallation(id(c.req.param('nodeId'))) }));
ardentRouter.get('/installations/:nodeId/profiles/:name/context-release', async c => {
  return c.json({ success: true, data: await getArdentContextRelease(id(c.req.param('nodeId')), id(c.req.param('name'))) });
});
ardentRouter.get('/installations/:nodeId/profiles/:name/context-adoptions/:releaseId', async c => {
  const releaseId = z.string().guid().safeParse(c.req.param('releaseId'));
  if (!releaseId.success) throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid context adoption release ID');
  return c.json({ success: true, data: await getArdentContextAdoption(id(c.req.param('nodeId')), id(c.req.param('name')), releaseId.data) });
});
ardentRouter.get('/profiles', async c => {
  const installations = await listArdentInstallations();
  return c.json({ success: true, data: installations.flatMap(installation => installation.profiles.map(profile => ({ ...profile,
    nodeId: installation.nodeId, nodeName: installation.nodeName, hostname: installation.hostname,
    installationVersion: installation.version, reachable: installation.reachable }))) });
});
const cursor = (raw: string | undefined, label: string) => {
  // An empty value is no cursor: a proxy that forwards Last-Event-ID unconditionally sends one when the
  // client had none, and that must start the stream from the beginning rather than be refused.
  const value = raw?.trim() === '' ? undefined : raw;
  if (value !== undefined && !/^\d{1,15}$/.test(value)) throw new HttpError(400, 'VALIDATION_ERROR', `Invalid ${label}`);
  return value;
};

/** The node agent's answer, or a 404/503 that says which side failed. Never buffers a success. */
async function openNodeStream(nodeId: string, profile: string, resource: string, type: string, signal: AbortSignal,
  options: { after?: string; lastEventId?: string } = {}): Promise<Response> {
  let upstream: Response;
  try { upstream = await streamArdentProfileResource(nodeId, profile, resource, { ...options, signal }); }
  catch (error: unknown) {
    if (error instanceof Error && error.message === 'Managed node not found') throw new HttpError(404, 'NOT_FOUND', 'Managed node not found');
    throw new HttpError(503, 'DEPENDENCY_UNAVAILABLE', error instanceof Error ? error.message.slice(0, 300) : 'Ardent node unavailable');
  }
  if (upstream.ok && upstream.body && (upstream.headers.get('content-type') ?? '').startsWith(type)) return upstream;
  await upstream.body?.cancel().catch(() => undefined);
  if (upstream.status === 404) throw new HttpError(404, 'NOT_FOUND', 'Ardent resource not found');
  if (upstream.status === 400) throw new HttpError(400, 'VALIDATION_ERROR', 'Ardent rejected the stream request');
  throw new HttpError(503, 'DEPENDENCY_UNAVAILABLE', `Ardent stream unavailable (agent HTTP ${upstream.status})`);
}

/**
 * Pass bytes through as the agent sends them. Nothing is buffered or re-framed;
 * a client disconnect cancels the node request, and an Oathweave stream closes
 * once its token stops authenticating.
 */
function relay(body: ReadableStream<Uint8Array>, authorization: string | undefined): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let stopWatching: (() => void) | undefined;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      stopWatching = watchOathweaveStream(authorization, () => {
        void reader.cancel().catch(() => undefined);
        try { controller.close(); } catch { /* already closed */ }
      });
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) { stopWatching?.(); controller.close(); return; }
        controller.enqueue(value);
      } catch (error: unknown) {
        stopWatching?.();
        controller.error(error instanceof Error ? error : new Error('Ardent stream failed'));
      }
    },
    cancel(reason) {
      stopWatching?.();
      return reader.cancel(reason).catch(() => undefined);
    },
  });
}

ardentRouter.get('/installations/:nodeId/profiles/:name/tasks/:taskId/stream', async c => {
  const nodeId = id(c.req.param('nodeId'));
  const profile = id(c.req.param('name'));
  const taskId = c.req.param('taskId');
  if (!/^[0-9a-f-]{36}$/.test(taskId)) throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid Ardent task ID');
  const after = cursor(c.req.query('after'), 'stream cursor');
  const lastEventId = cursor(c.req.header('Last-Event-ID'), 'Last-Event-ID');
  await requireArdentStudioAgent(nodeId);
  const upstream = await openNodeStream(nodeId, profile, `tasks/${taskId}/stream`, 'text/event-stream', c.req.raw.signal,
    { ...(after !== undefined ? { after } : {}), ...(lastEventId !== undefined ? { lastEventId } : {}) });
  return new Response(relay(upstream.body!, c.req.header('Authorization')), { status: 200, headers: {
    'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no',
  } });
});
ardentRouter.get('/installations/:nodeId/profiles/:name/artifacts/:artifactId', async (c, next) => {
  // The import list is a profile resource (below), not an artifact.
  if (c.req.param('artifactId') === 'imports') { await next(); return; }
  const nodeId = id(c.req.param('nodeId'));
  const profile = id(c.req.param('name'));
  const artifactId = c.req.param('artifactId');
  if (!/^[a-f0-9]{64}$/.test(artifactId)) throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid Ardent artifact ID');
  const upstream = await openNodeStream(nodeId, profile, `artifacts/${artifactId}`, 'application/octet-stream', c.req.raw.signal);
  const length = upstream.headers.get('content-length');
  return new Response(relay(upstream.body!, c.req.header('Authorization')), { status: 200, headers: {
    'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="ardent-${artifactId}.bin"`,
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Accel-Buffering': 'no',
    ...(length && /^\d{1,15}$/.test(length) ? { 'Content-Length': length } : {}),
  } });
});
/**
 * Artifact transfer v2 content: the real media type and name, and Range, If-Range, 206, 416, ETag and digest
 * headers passed through, streamed. The .bin route above stays as it was for older clients.
 */
ardentRouter.get('/installations/:nodeId/profiles/:name/artifacts/:artifactId/content', async c => {
  const nodeId = id(c.req.param('nodeId'));
  const profile = id(c.req.param('name'));
  const artifactId = c.req.param('artifactId');
  if (!/^[a-f0-9]{64}$/.test(artifactId)) throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid Ardent artifact ID');
  const range = c.req.header('Range');
  const ifRange = c.req.header('If-Range');
  if ((range !== undefined && !ARDENT_RANGE_PATTERN.test(range)) || (ifRange !== undefined && !ARDENT_IF_RANGE_PATTERN.test(ifRange)))
    throw new HttpError(400, 'VALIDATION_ERROR', 'Range must be one byte range and If-Range the artifact ETag or an HTTP date');
  await requireArdentProfileCapability(nodeId, profile, 'artifact_transfer');
  let upstream: Response;
  try {
    upstream = await streamArdentProfileResource(nodeId, profile, `artifacts/${artifactId}/content`, { signal: c.req.raw.signal,
      ...(range !== undefined ? { range } : {}), ...(ifRange !== undefined ? { ifRange } : {}), headers: attribution(c) });
  } catch (error: unknown) {
    if (error instanceof Error && error.message === 'Managed node not found') throw new HttpError(404, 'NOT_FOUND', 'Managed node not found');
    throw new HttpError(503, 'DEPENDENCY_UNAVAILABLE', error instanceof Error ? error.message.slice(0, 300) : 'Ardent node unavailable');
  }
  const passed = (names: string[]) => {
    const out: Record<string, string> = {};
    for (const name of names) {
      const value = upstream.headers.get(name);
      if (value !== null && ARDENT_CONTENT_HEADER_PATTERNS[name]!.test(value)) out[name] = value;
    }
    return out;
  };
  if (upstream.status === 416) {
    await upstream.body?.cancel().catch(() => undefined);
    return c.json({ success: false, error: { code: 'RANGE_NOT_SATISFIABLE', message: 'The requested range is outside the artifact' } }, 416,
      passed(['content-range', 'accept-ranges', 'etag']));
  }
  if ((upstream.status !== 200 && upstream.status !== 206) || !upstream.body) {
    await upstream.body?.cancel().catch(() => undefined);
    if (upstream.status === 404) throw new HttpError(404, 'NOT_FOUND', 'Ardent artifact not found');
    if (upstream.status === 400) throw new HttpError(400, 'VALIDATION_ERROR', 'Ardent rejected the content request');
    throw new HttpError(503, 'DEPENDENCY_UNAVAILABLE', `Ardent content unavailable (agent HTTP ${upstream.status})`);
  }
  const length = upstream.headers.get('content-length');
  return new Response(relay(upstream.body, c.req.header('Authorization')), { status: upstream.status, headers: {
    'Content-Type': ardentMediaType(upstream.headers.get('content-type')),
    'content-disposition': `attachment; filename="ardent-${artifactId}"`,
    ...passed(['content-range', 'accept-ranges', 'etag', 'repr-digest', 'x-content-sha256', 'content-disposition']),
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Accel-Buffering': 'no',
    // The bytes are the agent's output: never let a browser run them as a page of this origin.
    'Content-Security-Policy': "default-src 'none'; sandbox",
    ...(length && /^\d{1,15}$/.test(length) ? { 'Content-Length': length } : {}),
  } });
});
// ── Dependencies and portable agent definitions ──

/** HiveMem, HiveSkills and Emberpath as Magnus resolved them. Read only; ADMIN people and linked services. */
ardentRouter.get('/dependencies', async c => {
  const refresh = c.req.query('refresh');
  if (refresh !== undefined && !['true', 'false'].includes(refresh)) throw new HttpError(400, 'VALIDATION_ERROR', 'refresh is true or false');
  return c.json({ success: true, data: await dependencyReport({ refresh: refresh === 'true' }) });
});
ardentRouter.get('/installations/:nodeId/profiles/:name/definition', async c => {
  const nodeId = id(c.req.param('nodeId'));
  const profile = id(c.req.param('name'));
  // The export carries the persona and configuration, which a person reads only as an ADMIN.
  const actor = ardentActor(c, true);
  const exported = await exportArdentAgentDefinition(nodeId, profile);
  await logAuditEvent({ action: 'ardent.agent.definition-export', actorId: actor.actorId, targetType: 'ardent-profile', targetId: `${nodeId}:${profile}`,
    details: { ...actor.details, sha256: exported.definition.sha256, skills: exported.definition.skills.map(skill => `${skill.slug}@${skill.version}`),
      extensions: exported.definition.extensions.map(item => `${item.name}@${item.version}`), omitted: exported.omitted.length } });
  return c.json({ success: true, data: exported });
});
ardentRouter.post('/agent-definitions/validate', async c => {
  ardentActor(c, true);
  return c.json({ success: true, data: await validateArdentAgentDefinition(await c.req.json().catch(() => null)) });
});
ardentRouter.post('/agent-definitions/install', async c => {
  const actor = ardentActor(c, true);
  return c.json({ success: true, data: { operationId: await installArdentAgentDefinition(await c.req.json().catch(() => null), actor) } }, 202);
});

ardentRouter.get('/installations/:nodeId/profiles/:name/*', async c => {
  const nodeId = id(c.req.param('nodeId'));
  const name = id(c.req.param('name'));
  const marker = `/installations/${nodeId}/profiles/${name}/`;
  const resource = c.req.path.split(marker)[1] ?? '';
  if (!/^(?:openapi|status|profile|config|config\/schema|providers|channels|peers|peers\/config|memory\/status|skills|sessions|tasks|tasks\/[0-9a-f-]{36}(?:\/events|\/artifacts|\/recovery|\/lineage)?|artifacts\/[a-f0-9]{64}\/(?:manifest|manifest\/v2|renditions)|artifacts\/imports(?:\/[a-f0-9]{32})?|development|metrics|sessions\/[0-9a-f-]{36}\/messages|identity\/(?:soul|identity)(?:\/history)?)$/.test(resource)
    && !ARDENT_LUCENT_READ_PATTERN.test(resource))
    throw new HttpError(404, 'NOT_FOUND', 'Ardent resource unavailable');
  const lucent = ARDENT_LUCENT_READ_PATTERN.test(resource);
  const service = getUser(c).service !== undefined;
  if (service && !SERVICE_READ.test(resource) && !lucent) throw new HttpError(403, 'FORBIDDEN', 'This Ardent resource is not available to a service identity');
  // A person reads configuration only as an ADMIN; a service only for one.
  if (service && resource === 'config') ardentActor(c, true);
  const query: Record<string, string> = {};
  for (const [key, pattern] of Object.entries(lucent ? ardentLucentReadQuery(resource) : resource === 'tasks' ? TASK_LIST_QUERY : READ_QUERY)) {
    const value = c.req.query(key);
    if (value === undefined) continue;
    if (!pattern.test(value)) throw new HttpError(400, 'VALIDATION_ERROR', `Invalid ${key} query`);
    query[key] = value;
  }
  // An older agent would drop the session context and list direct sessions instead.
  if (MISSION_READ.test(resource) || query['context'] !== undefined) await requireArdentStudioAgent(nodeId, ARDENT_STUDIO_CAPABILITY.missions);
  // Likewise the task list filters: an agent below studio 5 would list unfiltered tasks.
  if (resource === 'metrics' || (resource === 'tasks' && ardentTaskQueryNeedsFilters(query))) await requireArdentStudioAgent(nodeId, ARDENT_STUDIO_CAPABILITY.operations);
  if (lucent) await requireArdentStudioAgent(nodeId, ARDENT_STUDIO_CAPABILITY.lucent);
  if (resource === 'metrics') {
    let metrics: { contentType: string; text: string };
    try { metrics = await getArdentProfileText(nodeId, name, resource, withHeaders(attribution(c))); }
    catch (error: unknown) {
      if (refusedStatus(error) === 404) throw new HttpError(404, 'NOT_FOUND', 'Ardent metrics need Ardent 3.4.0 or later on this profile');
      throw new HttpError(503, 'DEPENDENCY_UNAVAILABLE', error instanceof Error ? error.message.slice(0, 300) : 'Ardent node unavailable');
    }
    // OpenMetrics text as Ardent wrote it, for a scraper or a person; not wrapped in the JSON envelope.
    return c.body(metrics.text, 200, { 'Content-Type': METRICS_TYPE.test(metrics.contentType) ? metrics.contentType : 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  }
  const gate = RUNTIME_READS.find(([pattern]) => pattern.test(resource))?.[1];
  if (gate) await requireArdentProfileCapability(nodeId, name, gate);
  const headers = withHeaders(attribution(c));
  let data: unknown;
  try {
    data = headers ? await getArdentProfileResource(nodeId, name, resource, query, headers) : await getArdentProfileResource(nodeId, name, resource, query);
  } catch (error: unknown) {
    const status = refusedStatus(error);
    if (status === 404) throw new HttpError(404, 'NOT_FOUND', lucent ? 'Lucent is not installed on this profile, or the record does not exist' : 'Ardent resource not found');
    if (status === 400) throw new HttpError(400, 'VALIDATION_ERROR', 'Ardent rejected the read');
    throw new HttpError(503, 'DEPENDENCY_UNAVAILABLE', error instanceof Error ? error.message.slice(0, 300) : 'Ardent node unavailable');
  }
  // A service gets the same text and revision a person sees, and nothing Ardent may add later.
  if (service && resource === 'config') {
    const config = ardentConfigFileSchema.safeParse(data);
    if (!config.success) throw new HttpError(503, 'DEPENDENCY_UNAVAILABLE', 'Ardent returned an unexpected configuration');
    return c.json({ success: true, data: { revision: config.data.revision, text: config.data.text } });
  }
  return c.json({ success: true, data });
});

/** What the audit keeps of a mission or preview: identifiers, never the objective, context or identity texts. */
function actionAuditDetails(action: string, body: unknown): Record<string, unknown> {
  if (action === 'mission-submit') {
    const mission = ardentMissionSubmitSchema.safeParse(body);
    return mission.success ? { missionId: mission.data.mission.id, missionRevision: mission.data.mission.revision,
      sessionId: mission.data.session_id ?? null, idempotencyKey: mission.data.idempotency_key } : {};
  }
  if (action === 'preview-submit') {
    const preview = ardentPreviewSubmitSchema.safeParse(body);
    return preview.success ? { sessionId: preview.data.session_id ?? null, overrides: Object.keys(preview.data.overrides ?? {}).sort() } : {};
  }
  if (action === 'development-note' && body && typeof body === 'object' && 'kind' in body && typeof body.kind === 'string')
    return { kind: body.kind.slice(0, 64) };
  // A recovery decision is audited by its action and call, never by the result or note it carries.
  if (action === 'task-recovery') {
    const decision = ardentTaskRecoveryDecisionSchema.safeParse(body);
    return decision.success ? { decision: decision.data.action, callId: decision.data.call_id ?? null, deadlineSeconds: decision.data.deadline_seconds ?? null } : {};
  }
  // Lucent actions are audited by what they decide, never by a review note or a strategy's text.
  if (action === 'lucent-mode') { const value = ardentLucentModeSchema.safeParse(body); return value.success ? { mode: value.data.mode } : {}; }
  if (action === 'lucent-rollback') { const value = ardentLucentRollbackSchema.safeParse(body); return value.success ? { revision: value.data.revision } : {}; }
  if (action === 'lucent-review') { const value = ardentLucentReviewSchema.safeParse(body); return value.success ? { decision: value.data.decision } : {}; }
  if (action === 'lucent-challenge') {
    const value = ardentLucentChallengeSchema.safeParse(body);
    return value.success ? { taskId: value.data.task, revision: value.data.revision } : {};
  }
  if (action === 'lucent-feedback') {
    const value = ardentLucentFeedbackSchema.safeParse(body);
    return value.success ? { taskId: value.data.task, correct: value.data.correct } : {};
  }
  if (action === 'lucent-strategy' && body && typeof body === 'object' && 'scope' in body && typeof body.scope === 'string')
    return { scope: body.scope.slice(0, 64) };
  if (action === 'artifact-import') {
    const request = ardentArtifactImportSchema.safeParse(body);
    return request.success ? { peerId: request.data.peer_id, a2aTaskId: request.data.a2a_task_id, artifactId: request.data.artifact_id, taskId: request.data.task_id ?? null } : {};
  }
  return {};
}

/** Bodies checked here, before anything reaches a node; the node agent and Ardent check them again. */
const ACTION_BODIES: Partial<Record<string, z.ZodType>> = {
  'session-open': ardentSessionOpenSchema, 'mission-submit': ardentMissionSubmitSchema,
  'preview-submit': ardentPreviewSubmitSchema, 'development-note': ardentDevelopmentNoteSchema,
  'identity-save': ardentIdentityEditSchema, 'skill-set': ardentSkillEditSchema, 'config-save': ardentConfigEditSchema,
  'skill-install': ardentSkillInstallSchema, 'task-recovery': ardentTaskRecoveryDecisionSchema, 'artifact-import': ardentArtifactImportSchema,
  'peer-credential-reload': ardentCredentialReloadSchema.optional(), 'management-credential-rotate': ardentCredentialReloadSchema.optional(),
  ...ardentLucentActionBodies,
};
/** Targets checked here; the node agent checks them again. */
const ACTION_TARGETS: Partial<Record<string, RegExp>> = { 'identity-save': /^(?:soul|identity)$/, 'skill-set': /^[A-Za-z0-9_-]{1,100}$/, 'task-recovery': /^[0-9a-f-]{36}$/,
  'lucent-review': /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/ };
/** Lucent's own refusal, passed on with its status and Lucent's reason (a decided review, a stale revision, cognition off). */
function lucentRefusal(error: unknown): HttpError | undefined {
  const status = refusedStatus(error);
  const detail = (error instanceof AgentResponseError ? error.agentMessage : null)?.slice(0, 300);
  if (status === 400 || status === 413) return new HttpError(400, 'VALIDATION_ERROR', detail ? `Lucent rejected the request: ${detail}` : 'Lucent rejected the request');
  if (status === 404) return new HttpError(404, 'NOT_FOUND', detail ?? 'Lucent is not installed on this profile, or the record does not exist');
  if (status === 409) return new HttpError(409, 'CONFLICT', detail ?? 'Lucent refused the request in its current state');
  return undefined;
}

/**
 * A service's config-save may change only ARDENT_SERVICE_CONFIG_PATHS. Compare the edit with the
 * configuration it was based on, which must still be current; Ardent refuses the save if it changes
 * after this check. Answers the changed paths for the audit.
 */
async function checkServiceConfigEdit(nodeId: string, profile: string, body: unknown): Promise<string[]> {
  const edit = ardentConfigEditSchema.parse(body);
  let current: { revision: string; text: string };
  try { current = ardentConfigFileSchema.parse(await getArdentProfileResource(nodeId, profile, 'config')); }
  catch (error: unknown) {
    if (refusedStatus(error) === 404) throw new HttpError(404, 'NOT_FOUND', 'Ardent profile not found');
    throw new HttpError(503, 'DEPENDENCY_UNAVAILABLE', 'The current Ardent configuration could not be read');
  }
  if (current.revision !== edit.revision) throw new HttpError(409, 'CONFLICT', 'The Ardent revision changed; read it again and reapply the change');
  let result: { changed: string[]; forbidden: string[] };
  try { result = classifyServiceConfigEdit(current.text, edit.text); }
  catch (error: unknown) { throw new HttpError(400, 'VALIDATION_ERROR', error instanceof Error ? error.message : 'Invalid configuration'); }
  if (result.forbidden.length) throw new HttpError(403, 'CONFIG_PATH_FORBIDDEN',
    `A service may change only the model, provider limits, enabled skills and artifact size; refused: ${result.forbidden.slice(0, 10).join(', ')}`.slice(0, 500));
  return result.changed;
}

const Action = z.object({
  action: z.enum(['command-reconcile', 'profile-create', 'session-open', 'config-validate', 'config-save', 'peer-validate', 'peer-save', 'identity-save', 'identity-restore', 'provider-test', 'channel-test', 'peer-test', 'memory-search', 'task-submit', 'task-cancel', 'mission-submit', 'task-pause', 'task-resume', 'preview-submit', 'development-note', 'skill-set', 'service-start', 'service-stop', 'service-restart', 'package-install', 'context-stage', 'context-adopt', 'context-rollback', 'skill-install', 'task-recovery', 'artifact-import',
    'peer-credential-reload', 'management-credential-rotate', ...ARDENT_LUCENT_ACTIONS]),
  target: z.string().min(1).max(128).optional(), body: z.unknown().optional(),
  /** An execution context v1 for task-submit, mission-submit and preview-submit. An invalid one is dropped, never refused. */
  execution: z.unknown().optional(),
}).strict();
ardentRouter.post('/installations/:nodeId/profiles/:name/action', async c => {
  const nodeId = id(c.req.param('nodeId'));
  const profile = id(c.req.param('name'));
  const parsed = Action.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid Ardent action');
  const { action, target, body, execution: suppliedExecution } = parsed.data;
  const service = getUser(c).service !== undefined;
  if (service && !SERVICE_ACTIONS.has(action)) throw new HttpError(403, 'FORBIDDEN', 'A service identity may only open sessions, run tasks, missions and previews, record development notes, change identity, skills and model settings, and run the Lucent operator actions');
  if (action === 'command-reconcile') {
    // Node-wide, like package-install: the profile segment only satisfies the route. ADMIN people only.
    const actor = ardentActor(c, true);
    if (!target || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(target)) throw new HttpError(400, 'VALIDATION_ERROR', 'command-reconcile needs the command ID as target');
    const decision = ArdentCommandReconcileSchema.safeParse(body);
    if (!decision.success) throw new HttpError(400, 'VALIDATION_ERROR', decision.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ').slice(0, 500));
    return c.json({ success: true, data: await reconcileArdentCommandOwner(nodeId, target, decision.data, actor) });
  }
  const adminAction = SERVICE_ADMIN_ACTIONS.has(action);
  const actor = ardentActor(c, adminAction, adminAction || SERVICE_SUBJECT_ACTIONS.has(action));
  if (['context-stage', 'context-adopt', 'context-rollback'].includes(action)
    && (target !== undefined || !ArdentContextAdoptionInputSchema.safeParse(body).success))
    throw new HttpError(400, 'VALIDATION_ERROR', 'Context adoption requires exact release, source and policy pins without an arbitrary target');
  const shape = ACTION_BODIES[action]?.safeParse(body);
  if (shape && !shape.success) throw new HttpError(400, 'VALIDATION_ERROR', shape.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ').slice(0, 500));
  const targetPattern = ACTION_TARGETS[action];
  if (targetPattern && (!target || !targetPattern.test(target))) throw new HttpError(400, 'VALIDATION_ERROR', `Invalid ${action} target`);
  const configPaths = service && action === 'config-save' ? await checkServiceConfigEdit(nodeId, profile, body) : undefined;
  if ((action === 'task-pause' || action === 'task-resume') && (!target || !/^[0-9a-f-]{36}$/.test(target) || (body !== undefined && !z.object({}).strict().safeParse(body).success)))
    throw new HttpError(400, 'VALIDATION_ERROR', 'Task pause and resume need the task ID as target and no body');
  if (MISSION_ACTIONS.has(action) || (action === 'session-open' && body && typeof body === 'object' && 'context' in body))
    await requireArdentStudioAgent(nodeId, ARDENT_STUDIO_CAPABILITY.missions);
  else if (action === 'session-open' || (action === 'task-submit' && body && typeof body === 'object' && 'session_id' in body))
    await requireArdentStudioAgent(nodeId);
  if (action === 'skill-install' && target !== undefined) throw new HttpError(400, 'VALIDATION_ERROR', 'skill-install names the skill in its body, not as a target');
  if (action === 'artifact-import' && target !== undefined) throw new HttpError(400, 'VALIDATION_ERROR', 'artifact-import names the artifact in its body, not as a target');
  if (LUCENT_ACTIONS.has(action)) {
    if (action !== 'lucent-review' && target !== undefined) throw new HttpError(400, 'VALIDATION_ERROR', `${action} takes no target`);
    await requireArdentStudioAgent(nodeId, ARDENT_STUDIO_CAPABILITY.lucent);
  }
  if (CREDENTIAL_ACTIONS.has(action)) {
    if (target !== undefined) throw new HttpError(400, 'VALIDATION_ERROR', `${action} takes no target`);
    await requireArdentStudioAgent(nodeId, ARDENT_STUDIO_CAPABILITY.operations);
  }
  const runtimeGate = RUNTIME_ACTIONS[action];
  if (runtimeGate) await requireArdentProfileCapability(nodeId, profile, runtimeGate);
  // Attribution for the submit and runtime actions, from a studio 4 agent on: the execution context only to a
  // profile with lineage (older ones refuse an unknown body field), the request ID and trace to any.
  let extras: { execution?: ExecutionContext; trace?: { request_id?: string; traceparent?: string } } | undefined;
  if (EXECUTION_ACTIONS.has(action) || runtimeGate) {
    const context = EXECUTION_ACTIONS.has(action) ? parseExecutionContext(suppliedExecution) ?? readExecutionHeader(name => c.req.header(name)) : undefined;
    const forwarded = attribution(c, context);
    const trace = { ...(forwarded['x-request-id'] ? { request_id: forwarded['x-request-id'] } : {}), ...(forwarded['traceparent'] ? { traceparent: forwarded['traceparent'] } : {}) };
    const execution = context && await ardentAcceptsExecution(nodeId, profile) ? context : undefined;
    if ((execution || Object.keys(trace).length) && (runtimeGate || await ardentStudioAgentAt(nodeId, ARDENT_STUDIO_CAPABILITY.runtimeContracts)))
      extras = { ...(execution ? { execution } : {}), ...(Object.keys(trace).length ? { trace } : {}) };
  }
  // A skill installation sends the node the release Magnus fetched and checked, never anything the caller sent.
  let nodeBody = body;
  let installDetails: Record<string, unknown> = {};
  if (action === 'skill-install') {
    const request = ardentSkillInstallSchema.parse(body);
    await requireArdentStudioAgent(nodeId, ARDENT_STUDIO_CAPABILITY.skillInstall);
    installDetails = { source: request.source, name: request.name, version: request.version, channel: request.channel ?? 'stable', enable: request.enable ?? false,
      pinned: request.pinned ?? false };
    let release: Awaited<ReturnType<typeof fetchArdentSkillRelease>>;
    try { release = await fetchArdentSkillRelease(request); }
    catch (error: unknown) {
      const failure = error instanceof HttpError ? error : new HttpError(503, 'DEPENDENCY_UNAVAILABLE', 'The HiveSkills release could not be fetched');
      await logAuditEvent({ action: 'ardent.skill-install', actorId: actor.actorId, targetType: 'ardent-profile', targetId: `${nodeId}:${profile}`,
        details: { target: null, ...actor.details, ...installDetails, outcome: 'failed', code: failure.code, dispatched: false } });
      throw failure;
    }
    installDetails = { ...installDetails, sha256: release.sha256, files: release.files };
    // `pinned` is the Control API's concern; the node agent's body stays the one every agent accepts.
    const { pinned: _pinned, ...forNode } = request;
    nodeBody = { ...forNode, sha256: release.sha256, archive_base64: release.archiveBase64 };
  }
  // The node writes ARDENT_INSTANCE_REF=<node>.<profile> into each profile after the install; agents before studio 4 ignore it.
  if (action === 'package-install') nodeBody = { node_id: nodeId };
  try {
    const result = extras ? await performArdentAction(nodeId, profile, action, target, nodeBody, extras) : await performArdentAction(nodeId, profile, action, target, nodeBody);
    await logAuditEvent({ action: `ardent.${action}`, actorId: actor.actorId,
      targetType: 'ardent-profile', targetId: `${nodeId}:${profile}`, details: {
        target: target ?? null, ...actor.details, ...actionAuditDetails(action, body), ...installDetails, ...(configPaths ? { configPaths } : {}),
        ...(extras?.execution ? { executionRoot: extras.execution.root } : {}),
        ...(['context-stage', 'context-adopt', 'context-rollback'].includes(action) ? ArdentContextAdoptionInputSchema.parse(body) : {})
      } });
    return c.json({ success: true, data: result });
  } catch (error: unknown) {
    // A held command owner, or this action's own unknown outcome, blocks the node: say which and what to do.
    const blocked = await ardentOwnerBlock(nodeId, error).catch(() => undefined);
    const refusal = blocked ?? (LUCENT_ACTIONS.has(action) ? lucentRefusal(error) : MISSION_ACTIONS.has(action) || runtimeGate ? ardentRefusal(error) : REVISION_ACTIONS.has(action) ? revisionRefusal(error)
      : action === 'skill-install' ? skillInstallRefusal(error) : CREDENTIAL_ACTIONS.has(action) ? credentialRefusal(error) : undefined);
    const failure = refusal ?? new HttpError(503, 'DEPENDENCY_UNAVAILABLE', actionFailure(error));
    try {
      await logAuditEvent({ action: `ardent.${action}`, actorId: actor.actorId, targetType: 'ardent-profile', targetId: `${nodeId}:${profile}`,
        details: { target: target ?? null, ...actor.details, ...installDetails, outcome: failure.code === 'ARDENT_OUTCOME_UNKNOWN' ? 'unknown' : 'failed',
          code: failure.code, commandId: managedCommandOf(error) ?? null } });
    } catch (auditError: unknown) {
      console.warn(`[ardent] audit of a failed ${action} on ${nodeId}:${profile} failed: ${auditError instanceof Error ? auditError.message : String(auditError)}`);
    }
    throw failure;
  }
});

/** What a failed action reports: the node agent's own reason when it gave one. */
function actionFailure(error: unknown): string {
  if (error instanceof AgentResponseError && error.agentMessage) return `Ardent action failed: ${error.agentMessage}`.slice(0, 300);
  return error instanceof Error ? error.message.slice(0, 300) : 'Ardent action unavailable';
}

// ── New Agent and Enable HiveMem operations ──

const operationId = (value: string | undefined) => {
  if (!value || !/^[0-9a-f-]{36}$/.test(value)) throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid operation ID');
  return value;
};

ardentRouter.post('/agents', async c => {
  const actor = ardentActor(c, true);
  const operation = await startArdentAgentDeploy(await c.req.json().catch(() => null), actor);
  return c.json({ success: true, data: { operationId: operation } }, 202);
});
ardentRouter.get('/agents/operations/:id', async c => c.json({ success: true, data: await getArdentAgentOperation(operationId(c.req.param('id'))) }));
ardentRouter.get('/agents/operations/:id/stream', async c => {
  const id = operationId(c.req.param('id'));
  let last = JSON.stringify(await getArdentAgentOperation(id));
  const encoder = new TextEncoder();
  const signal = c.req.raw.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopWatching: (() => void) | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        if (timer) clearTimeout(timer);
        stopWatching?.();
        try { controller.close(); } catch { /* already closed */ }
      };
      const send = (event: string, data: string) => controller.enqueue(encoder.encode(`event: ${event}\ndata: ${data}\n\n`));
      stopWatching = watchOathweaveStream(c.req.header('Authorization'), close);
      signal.addEventListener('abort', close, { once: true });
      const started = Date.now();
      let quietSince = Date.now();
      const finished = (text: string) => (JSON.parse(text) as { status: string }).status !== 'running';
      send('operation', last);
      if (finished(last)) { send('done', last); close(); return; }
      const poll = async () => {
        if (closed) return;
        try {
          const next = JSON.stringify(await getArdentAgentOperation(id));
          if (next !== last) { last = next; quietSince = Date.now(); send('operation', next); }
          if (finished(next)) { send('done', next); close(); return; }
          if (Date.now() - quietSince > 15_000) { quietSince = Date.now(); controller.enqueue(encoder.encode(': keepalive\n\n')); }
          // A client reconnects after this; the operation keeps running.
          if (Date.now() - started > 15 * 60_000) { close(); return; }
        } catch { close(); return; }
        timer = setTimeout(() => { void poll(); }, 500);
      };
      timer = setTimeout(() => { void poll(); }, 500);
    },
    cancel() {
      if (timer) clearTimeout(timer);
      stopWatching?.();
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache',
    'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' } });
});
ardentRouter.post('/agents/operations/:id/resume', async c => {
  const id = operationId(c.req.param('id'));
  const actor = ardentActor(c, true);
  // The body is optional; it carries only the Emberpath client key an operation may still need.
  const text = await c.req.text();
  let body: unknown;
  try { body = text.trim() ? JSON.parse(text) : undefined; }
  catch { throw new HttpError(400, 'VALIDATION_ERROR', 'The body must be JSON'); }
  return c.json({ success: true, data: { operationId: await resumeArdentAgentOperation(id, actor, body) } }, 202);
});
ardentRouter.post('/installations/:nodeId/profiles/:name/hivemem', async c => {
  const nodeId = id(c.req.param('nodeId'));
  const profile = id(c.req.param('name'));
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(profile)) throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid Ardent profile');
  const actor = ardentActor(c, true);
  return c.json({ success: true, data: { operationId: await startArdentHiveMemEnable(nodeId, profile, actor) } }, 202);
});
/** Set Emberpath key: set or rotate the Emberpath client key of an existing agent. ADMIN, or a service acting for an ADMIN. */
ardentRouter.post('/installations/:nodeId/profiles/:name/model-credential', async c => {
  const nodeId = id(c.req.param('nodeId'));
  const profile = id(c.req.param('name'));
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(profile)) throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid Ardent profile');
  const actor = ardentActor(c, true);
  const body: unknown = await c.req.json().catch(() => null);
  return c.json({ success: true, data: { operationId: await startArdentModelCredentialSet(nodeId, profile, body, actor) } }, 202);
});
