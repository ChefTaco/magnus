import { optional } from '../utils/optional.js';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppVariables } from '../types/index.js';
import { getDb } from '../db/index.js';
import { authMiddleware, getUser, requireRole } from '../middleware/auth.js';
import { HttpError } from '../middleware/error-handler.js';
import { parseBody, parseInput } from '../utils/validate.js';
import { logAuditEvent } from '../services/audit-service.js';
import { approveCapturedSkill, authenticateRegistryToken, assignSkillTargets, captureSkillRevision, desiredManifest, enrollClient, HELD_CAPTURE_STATUS, identity, isOwnHeldCapture, listHeldCaptures, publishRevision, registryKind, rejectCapturedSkill, revisionMetadata, isDeployHost } from '../services/hermes-registry-service.js';
import { requestCoreSlot, settleCoreSlot } from '../services/hermes-core-rollout.js';
import { refreshTrackedSources } from '../services/hermes-plugin-source.js';

export const hermesRegistryRouter = new Hono<AppVariables>();
/** The sync job repeats a refused capture on every run; audit each distinct one once a day. */
const refusedCaptures = new Map<string, number>();
function firstRefusalToday(key: string, now = Date.now()): boolean {
  if (refusedCaptures.size > 5_000) refusedCaptures.clear();
  const seen = refusedCaptures.get(key);
  if (seen !== undefined && now - seen < 24 * 60 * 60_000) return false;
  refusedCaptures.set(key, now);
  return true;
}
const client = (c: { req: { header: (name: string) => string | undefined } }, scope: 'pull' | 'submit') =>
  authenticateRegistryToken(c.req.header('x-hermes-registry-token'), scope);

hermesRegistryRouter.post('/clients', authMiddleware, requireRole('ADMIN'), async c => {
  const body = await parseBody(c, z.object({ nodeId: z.string(), installationId: z.string(), canSubmit: z.boolean().default(true) }));
  const result = await enrollClient(body.nodeId, body.installationId, body.canSubmit);
  await logAuditEvent({ action: 'hermes.registry.enroll', actorId: getUser(c).userId, targetType: 'hermes-installation', targetId: body.installationId,
    details: { host: result.host, canPull: result.canPull, canSubmit: result.canSubmit } });
  return c.json({ success: true, data: result }, 201);
});

hermesRegistryRouter.get('/manifest', async c => {
  const { installation } = await client(c, 'pull');
  return c.json({ success: true, data: { installationId: installation.id, components: await desiredManifest(installation.id) } });
});

hermesRegistryRouter.post('/core/slot', async c => {
  const { host, installation } = await client(c, 'pull');
  return c.json({ success: true, data: { ...await requestCoreSlot(host, installation.id), hermesHome: installation.hermesHome,
    hermesBin: installation.hermesBin } });
});

hermesRegistryRouter.post('/core/receipts', async c => {
  const { host, installation } = await client(c, 'pull');
  const body = await parseBody(c, z.object({ commit: z.string().regex(/^[a-f0-9]{40}$/), status: z.enum(['applied', 'failed']),
    evidence: z.object({ beforeVersion: z.string().max(100).optional(), afterVersion: z.string().max(100).optional(),
      beforeGatewayActive: z.boolean().optional(), afterGatewayActive: z.boolean().optional(), backupSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
      nativeReceiptSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(), toolCheck: z.boolean().optional(), pluginCheck: z.boolean().optional(),
      error: z.string().max(500).optional() }) }));
  return c.json({ success: true, data: await settleCoreSlot(host, installation.id, { commit: body.commit, status: body.status, evidence: { ...optional("beforeVersion", body.evidence.beforeVersion), ...optional("afterVersion", body.evidence.afterVersion), ...optional("beforeGatewayActive", body.evidence.beforeGatewayActive), ...optional("afterGatewayActive", body.evidence.afterGatewayActive), ...optional("backupSha256", body.evidence.backupSha256), ...optional("nativeReceiptSha256", body.evidence.nativeReceiptSha256), ...optional("toolCheck", body.evidence.toolCheck), ...optional("pluginCheck", body.evidence.pluginCheck), ...optional("error", body.evidence.error) } }) });
});

hermesRegistryRouter.get('/profiles', async c => {
  const { installation } = await client(c, 'submit');
  const profiles = await getDb().hermesProfile.findMany({ where: { installationId: installation.id }, select: { id: true, profileHome: true } });
  return c.json({ success: true, data: { installationId: installation.id, hermesBin: installation.hermesBin,
    profiles: profiles.length ? profiles : [{ id: '', profileHome: installation.hermesHome }] } });
});

hermesRegistryRouter.post('/tool-surface', async c => {
  const { installation } = await client(c, 'pull');
  const body = await parseBody(c, z.object({ profileId: z.string().default(''), surface: z.array(z.object({
    platform: identity, enabled: z.array(z.string().min(1).max(120)).max(250),
  })).min(1).max(16) }));
  const profile = body.profileId ? await getDb().hermesProfile.findFirst({ where: { id: body.profileId, installationId: installation.id } }) : null;
  if (body.profileId && !profile) throw new HttpError(403, 'INVALID_PROFILE', 'Tool surface profile is not on this installation');
  if (profile) {
    let capabilities: Record<string, unknown> = {};
    try { capabilities = JSON.parse(profile.capabilities) as Record<string, unknown>; } catch { /* replace malformed inventory */ }
    await getDb().hermesProfile.update({ where: { id: profile.id }, data: { capabilities: JSON.stringify({ ...capabilities,
      toolSurface: body.surface, toolSurfaceObservedAt: new Date().toISOString() }) } });
  } else {
    let raw: Record<string, unknown> = {};
    try { raw = JSON.parse(installation.rawStatus) as Record<string, unknown>; } catch { /* replace malformed inventory */ }
    await getDb().hermesInstallation.update({ where: { id: installation.id }, data: { rawStatus: JSON.stringify({ ...raw,
      toolSurface: body.surface, toolSurfaceObservedAt: new Date().toISOString() }) } });
  }
  return c.json({ success: true, data: { profileId: body.profileId, platforms: body.surface.length } });
});

hermesRegistryRouter.get('/policy', async c => {
  const { installation } = await client(c, 'pull');
  const profiles = await getDb().hermesProfile.findMany({ where: { installationId: installation.id }, select: { id: true, profileHome: true } });
  const homes = new Map(profiles.map(profile => [profile.id, profile.profileHome]));
  const rows = await getDb().hermesToolsetPolicy.findMany({ where: { installationId: installation.id } });
  const policies = rows.map(row => {
    let metadata: Record<string, unknown> = {};
    try { metadata = JSON.parse(row.metadata) as Record<string, unknown>; } catch { /* malformed metadata is ignored */ }
    const platforms = Array.isArray(metadata['platforms']) ? metadata['platforms'].filter(value => typeof value === 'string' && identity.safeParse(value).success) : ['cli'];
    return { id: row.id, profileId: row.profileId, profileHome: row.profileId ? homes.get(row.profileId) ?? '' : installation.hermesHome,
      hermesBin: installation.hermesBin, toolset: row.toolset, enabled: row.enabled, platforms, approvalMode: row.approvalMode,
      perToolHooks: JSON.parse(row.perToolHooks) as unknown, allowList: JSON.parse(row.allowList) as unknown,
      denyList: JSON.parse(row.denyList) as unknown };
  }).filter(row => !!row.profileHome);
  return c.json({ success: true, data: { policies } });
});

hermesRegistryRouter.post('/policy/receipts', async c => {
  const { installation } = await client(c, 'pull');
  const body = await parseBody(c, z.object({ id: z.string(), status: z.enum(['applied', 'failed', 'unsupported']), error: z.string().max(500).optional() }));
  const row = await getDb().hermesToolsetPolicy.findUnique({ where: { id: body.id } });
  if (!row || row.installationId !== installation.id) throw new HttpError(403, 'INVALID_POLICY', 'Policy is outside this installation');
  await getDb().hermesToolsetPolicy.update({ where: { id: row.id }, data: { status: body.status, lastSyncedAt: new Date(),
    metadata: JSON.stringify({ ...JSON.parse(row.metadata) as Record<string, unknown>, lastRegistryError: body.error ?? null }) } });
  return c.json({ success: true, data: { id: row.id, status: body.status } });
});

hermesRegistryRouter.get('/artifacts/:kind/:slug/:revision', async c => {
  const { installation } = await client(c, 'pull');
  const kind = parseInput(c.req.param('kind'), registryKind);
  const slug = parseInput(c.req.param('slug'), identity);
  const number = parseInput(c.req.param('revision'), z.coerce.number().int().positive());
  const allowed = (await desiredManifest(installation.id)).some(item => item.kind === kind && item.slug === slug && item.revision === number);
  if (!allowed) throw new HttpError(403, 'REGISTRY_TARGET_REQUIRED', 'Artifact is not assigned to this installation');
  const revision = await getDb().hermesRegistryRevision.findUnique({ where: { kind_slug_revision: { kind, slug, revision: number } } });
  // A capture waiting for approval is served only to the installation that made it.
  if (!revision || (revision.status !== 'published' && !isOwnHeldCapture(revision, installation.id)))
    throw new HttpError(404, 'NOT_FOUND', 'Published artifact not found');
  return c.json({ success: true, data: { kind, slug, revision: number, sha256: revision.sha256, artifact: JSON.parse(revision.artifactJson) } });
});

hermesRegistryRouter.post('/capture', async c => {
  const { installation, host } = await client(c, 'submit');
  const body = await parseBody(c, z.object({ slug: identity, profileId: z.string().default(''), artifact: z.unknown().optional(),
    baseRevision: z.number().int().nonnegative().optional(), tags: z.array(identity).max(32).default([]) }));
  if (body.profileId && !(await getDb().hermesProfile.findFirst({ where: { id: body.profileId, installationId: installation.id } })))
    throw new HttpError(403, 'INVALID_PROFILE', 'Profile does not belong to this installation');
  // A capture is never published by the host that sends it: it waits for an administrator, and
  // until then it applies to the capturing installation only.
  let result: Awaited<ReturnType<typeof captureSkillRevision>>;
  try {
    result = await captureSkillRevision({ slug: body.slug, artifact: body.artifact, tags: body.tags, profileId: body.profileId,
      installationId: installation.id, sourceHost: host, baseRevision: body.baseRevision });
  } catch (error) {
    if (error instanceof HttpError && error.code === 'REGISTRY_SLUG_OWNED'
      && firstRefusalToday(`${installation.id}:${body.slug}:${body.baseRevision ?? 0}`))
      await logAuditEvent({ action: 'hermes.registry.capture_refused', actorId: `node:${installation.id}`, targetType: 'hermes-skill', targetId: body.slug,
        details: { host, baseRevision: body.baseRevision ?? 0, reason: 'skill belongs to another installation' } });
    throw error;
  }
  if (!result.duplicate && result.revision.status === HELD_CAPTURE_STATUS) {
    await assignSkillTargets(body.slug, body.tags, body.profileId, host, installation.id);
  }
  await logAuditEvent({ action: 'hermes.registry.capture', actorId: `node:${installation.id}`, targetType: 'hermes-skill', targetId: body.slug,
    details: { revision: result.revision.revision, status: result.revision.status, duplicate: result.duplicate, host } });
  return c.json({ success: true, data: { revision: result.revision.revision, sha256: result.revision.sha256, status: result.revision.status, duplicate: result.duplicate } }, result.duplicate ? 200 : 201);
});

hermesRegistryRouter.post('/receipts', async c => {
  const { installation, node } = await client(c, 'pull');
  const body = await parseBody(c, z.object({ kind: registryKind, slug: identity, profileId: z.string().default(''), revision: z.number().int().positive(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/), status: z.enum(['applied', 'drifted', 'failed', 'busy', 'unsupported']), details: z.record(z.string(), z.unknown()).default({}) }));
  const target = await getDb().hermesRegistryTarget.findUnique({ where: { kind_slug_installationId_profileId: {
    kind: body.kind, slug: body.slug, installationId: installation.id, profileId: body.profileId } } });
  const revision = await getDb().hermesRegistryRevision.findUnique({ where: { kind_slug_revision: { kind: body.kind, slug: body.slug, revision: body.revision } } });
  if (!target || !revision || revision.sha256 !== body.sha256) throw new HttpError(403, 'REGISTRY_RECEIPT_INVALID', 'Receipt does not match an assigned revision');
  const desired = (await desiredManifest(installation.id)).find(item => item.kind === body.kind && item.slug === body.slug
    && item.profileId === body.profileId);
  if (!desired || desired.revision !== body.revision || desired.sha256 !== body.sha256)
    throw new HttpError(409, 'REGISTRY_RECEIPT_STALE', 'Receipt no longer matches the desired immutable revision');
  const data = await getDb().hermesRegistryReceipt.create({ data: { nodeId: node.id, installationId: installation.id, profileId: body.profileId,
    kind: body.kind, slug: body.slug, revision: body.revision, sha256: body.sha256, status: body.status,
    detailsJson: JSON.stringify(body.details) } });
  await getDb().hermesRegistryTarget.update({ where: { id: target.id }, data: { observedRevision: body.status === 'applied' ? body.revision : target.observedRevision,
    status: body.status, lastReceiptAt: data.createdAt, error: body.status === 'applied' ? null : String(body.details['error'] ?? body.status).slice(0, 500) } });
  return c.json({ success: true, data: { receiptId: data.id } }, 201);
});

hermesRegistryRouter.post('/inventory', async c => {
  const { installation } = await client(c, 'pull');
  const item = z.object({ profileId: z.string().default(''), kind: z.enum(['plugin', 'mcp']), slug: identity,
    pluginType: z.enum(['general', 'memory-provider', 'context-engine', 'transport', 'provider']).nullable().default(null),
    sourceKind: z.enum(['bundled', 'git', 'pip', 'local', 'remote', 'unknown']), sourceUrl: z.string().url().nullable().default(null),
    commit: z.string().regex(/^[a-f0-9]{40}$/).nullable().default(null), version: z.string().max(100).nullable().default(null),
    status: z.string().max(100) });
  const body = await parseBody(c, z.object({ items: z.array(item).max(500) }));
  for (const observed of body.items) {
    if (observed.sourceUrl) {
      const source = new URL(observed.sourceUrl);
      if (source.protocol !== 'https:' || source.username || source.password || source.search || source.hash)
        throw new HttpError(400, 'INVALID_SOURCE', 'Inventory source URL must be public and free of credentials');
    }
    if (observed.profileId && !(await getDb().hermesProfile.findFirst({ where: { id: observed.profileId, installationId: installation.id } })))
      throw new HttpError(403, 'INVALID_PROFILE', 'Inventory profile is not on this installation');
    await getDb().hermesRegistryInventory.upsert({ where: { installationId_profileId_kind_slug: { installationId: installation.id,
      profileId: observed.profileId, kind: observed.kind, slug: observed.slug } },
    create: { installationId: installation.id, ...observed }, update: { ...observed, observedAt: new Date() } });
  }
  return c.json({ success: true, data: { count: body.items.length } });
});

hermesRegistryRouter.post('/revisions', authMiddleware, requireRole('ADMIN', 'OPERATOR'), async c => {
  const body = await parseBody(c, z.object({ kind: registryKind, slug: identity, artifact: z.unknown().optional(), metadata: z.record(z.string(), z.unknown()).default({}), baseRevision: z.number().int().nonnegative().optional() }));
  if (body.artifact === undefined) throw new HttpError(400, 'INVALID_ARTIFACT', 'Artifact is required');
  const result = await publishRevision({ "kind": body.kind, "slug": body.slug, "metadata": body.metadata, ...optional("artifact", body.artifact), ...optional("baseRevision", body.baseRevision), artifact: body.artifact, publishedBy: getUser(c).userId });
  await logAuditEvent({ action: 'hermes.registry.publish', actorId: getUser(c).userId, targetType: body.kind, targetId: body.slug,
    details: { revision: result.revision.revision, status: result.revision.status } });
  return c.json({ success: true, data: { revision: result.revision.revision, sha256: result.revision.sha256, status: result.revision.status, duplicate: result.duplicate } }, 201);
});

hermesRegistryRouter.post('/sources/refresh', authMiddleware, requireRole('ADMIN', 'OPERATOR'), async c => {
  const results = await refreshTrackedSources();
  await logAuditEvent({ action: 'hermes.registry.publish', actorId: getUser(c).userId, targetType: 'hermes-plugin-source', targetId: 'refresh',
    details: { results: results.map(row => ({ kind: row.kind, slug: row.slug, status: row.status, commit: row.commit })) } });
  return c.json({ success: true, data: results });
});

hermesRegistryRouter.post('/targets', authMiddleware, requireRole('ADMIN', 'OPERATOR'), async c => {
  const body = await parseBody(c, z.object({ kind: registryKind, slug: identity, installationId: z.string(), profileId: z.string().default(''),
    pinnedRevision: z.number().int().positive().nullable().default(null), enabled: z.boolean().default(true) }));
  const installation = await getDb().hermesInstallation.findUnique({ where: { id: body.installationId } });
  if (!installation || !isDeployHost(installation.hostname.split('.')[0]!.toLowerCase()))
    throw new HttpError(403, 'REGISTRY_PULL_DISABLED', 'Only named rollout hosts may be assigned');
  if (body.profileId && !(await getDb().hermesProfile.findFirst({ where: { id: body.profileId, installationId: body.installationId } })))
    throw new HttpError(400, 'INVALID_PROFILE', 'Profile is not on the target installation');
  if (body.pinnedRevision !== null && !(await getDb().hermesRegistryRevision.findFirst({ where: {
    kind: body.kind, slug: body.slug, revision: body.pinnedRevision, status: 'published' } })))
    throw new HttpError(400, 'INVALID_PIN', 'Pinned revision is not published');
  if (body.kind === 'plugin' && body.enabled) {
    const release = await getDb().hermesRegistryRevision.findFirst({ where: { kind: 'plugin', slug: body.slug, status: 'published',
      ...(body.pinnedRevision === null ? {} : { revision: body.pinnedRevision }) }, orderBy: { revision: 'desc' } });
    if (!release) throw new HttpError(400, 'INVALID_TARGET', 'Plugin has no published release');
    if ((JSON.parse(release.metadataJson) as Record<string, unknown>)['consentRequiresPreinstalledTarget'] === true) {
      const commit = (JSON.parse(release.artifactJson) as { commit: string }).commit;
      const installed = await getDb().hermesRegistryInventory.findUnique({ where: { installationId_profileId_kind_slug: {
        installationId: body.installationId, profileId: body.profileId, kind: 'plugin', slug: body.slug } } });
      if (!installed || installed.commit !== commit || !/^(enabled|loaded|active)$/i.test(installed.status.trim()))
        throw new HttpError(409, 'CONSENT_NOT_INSTALLED', 'Target must install the consented plugin commit interactively before enrollment');
    }
  }
  if (body.kind === 'mcp') {
    const release = await getDb().hermesRegistryRevision.findFirst({ where: { kind: 'mcp', slug: body.slug, status: 'published',
      ...(body.pinnedRevision === null ? {} : { revision: body.pinnedRevision }) }, orderBy: { revision: 'desc' } });
    if (!release || (JSON.parse(release.artifactJson) as { ownerHost: string }).ownerHost.toLowerCase() !== installation.hostname.split('.')[0]!.toLowerCase())
      throw new HttpError(403, 'MCP_OWNER_MISMATCH', 'MCP backend must be assigned to its owning host');
  }
  const row = await getDb().hermesRegistryTarget.upsert({ where: { kind_slug_installationId_profileId: { kind: body.kind, slug: body.slug,
    installationId: body.installationId, profileId: body.profileId } }, create: body, update: { pinnedRevision: body.pinnedRevision, enabled: body.enabled, status: 'pending' } });
  await logAuditEvent({ action: 'hermes.registry.target', actorId: getUser(c).userId, targetType: body.kind, targetId: body.slug,
    details: { installationId: body.installationId, profileId: body.profileId, pinnedRevision: body.pinnedRevision, enabled: body.enabled } });
  return c.json({ success: true, data: row });
});

// The captured skills that wait for an administrator. Contents come from the review read below.
hermesRegistryRouter.get('/held-captures', authMiddleware, requireRole('ADMIN'), async c =>
  c.json({ success: true, data: await listHeldCaptures() }));

// What an administrator reads before deciding on a revision: its provenance and every file.
hermesRegistryRouter.get('/revisions/:kind/:slug/:revision', authMiddleware, requireRole('ADMIN'), async c => {
  const kind = parseInput(c.req.param('kind'), registryKind);
  const slug = parseInput(c.req.param('slug'), identity);
  const revision = parseInput(c.req.param('revision'), z.coerce.number().int().positive());
  const row = await getDb().hermesRegistryRevision.findUnique({ where: { kind_slug_revision: { kind, slug, revision } } });
  if (!row) throw new HttpError(404, 'NOT_FOUND', 'Revision not found');
  const metadata = revisionMetadata(row);
  const artifact = JSON.parse(row.artifactJson) as { files?: Array<{ path: string; contentBase64: string; sha256: string; mode: number }> } & Record<string, unknown>;
  const { files: storedFiles, ...manifest } = artifact;
  const files = (storedFiles ?? []).map(entry => {
    const bytes = Buffer.from(entry.contentBase64, 'base64');
    const text = bytes.toString('utf8');
    // Text is returned readable; anything else stays base64.
    return Buffer.from(text, 'utf8').equals(bytes) && !text.includes('\u0000')
      ? { path: entry.path, mode: entry.mode, sha256: entry.sha256, size: bytes.length, text }
      : { path: entry.path, mode: entry.mode, sha256: entry.sha256, size: bytes.length, contentBase64: entry.contentBase64 };
  });
  const owner = kind === 'skill' ? await getDb().hermesRegistrySlugOwner.findUnique({ where: { kind_slug: { kind, slug } } }) : null;
  // A person may publish a revision with metadata of any shape: only text is passed on.
  const text = (value: unknown) => typeof value === 'string' ? value : null;
  return c.json({ success: true, data: { kind, slug, revision, sha256: row.sha256, status: row.status, sourceHost: row.sourceHost,
    publishedBy: row.publishedBy, createdAt: row.createdAt, ownerInstallationId: owner?.installationId ?? null,
    tags: Array.isArray(metadata['tags']) ? metadata['tags'].filter(tag => typeof tag === 'string') : [], authorProfileId: text(metadata['authorProfileId']),
    capturedByInstallationId: text(metadata['capturedByInstallationId']), admissionReason: text(metadata['admissionReason']),
    consentBy: text(metadata['consentBy']), artifact: manifest, files } });
});

hermesRegistryRouter.post('/revisions/:kind/:slug/:revision/consent', authMiddleware, requireRole('ADMIN'), async c => {
  const kind = parseInput(c.req.param('kind'), registryKind);
  const slug = parseInput(c.req.param('slug'), identity);
  const revision = parseInput(c.req.param('revision'), z.coerce.number().int().positive());
  const body = await parseBody(c, z.object({ evidence: z.string().min(20).max(2000) }));
  if (kind === 'skill') {
    // A captured skill reaches other installations only from here. Conflicting and quarantined
    // captures are never approved: they need a new reviewed revision.
    const approved = await approveCapturedSkill(slug, revision, { evidence: body.evidence, approvedBy: getUser(c).userId });
    await logAuditEvent({ action: 'hermes.registry.capture_approve', actorId: getUser(c).userId, targetType: 'hermes-skill', targetId: slug,
      details: { revision, sha256: approved.sha256, host: approved.sourceHost, capturedByInstallationId: approved.capturedByInstallationId,
        tags: approved.tags, assignedTargets: approved.assignedTargets } });
    return c.json({ success: true, data: { kind, slug, revision, status: 'published', assignedTargets: approved.assignedTargets } });
  }
  const row = await getDb().hermesRegistryRevision.findUnique({ where: { kind_slug_revision: { kind, slug, revision } } });
  if (!row || row.status !== 'needs-consent') throw new HttpError(409, 'CONSENT_NOT_PENDING', 'Revision is not waiting for consent');
  if (kind === 'plugin') {
    const release = JSON.parse(row.artifactJson) as { commit: string };
    const targets = await getDb().hermesRegistryTarget.findMany({ where: { kind: 'plugin', slug, enabled: true } });
    const observed = await getDb().hermesRegistryInventory.findMany({ where: { kind: 'plugin', slug, commit: release.commit } });
    const missing = targets.filter(target => !observed.some(item => item.installationId === target.installationId
      && item.profileId === target.profileId && /^(enabled|loaded|active)$/i.test(item.status.trim())));
    if (missing.length) throw new HttpError(409, 'CONSENT_NOT_INSTALLED',
      'Each enabled target must first install this commit and grant capabilities interactively');
  }
  await getDb().hermesRegistryRevision.update({ where: { id: row.id }, data: { status: 'published', metadataJson: JSON.stringify({
    ...JSON.parse(row.metadataJson) as Record<string, unknown>, consentEvidence: body.evidence, consentBy: getUser(c).userId,
    consentRequiresPreinstalledTarget: kind === 'plugin' }) } });
  await logAuditEvent({ action: 'hermes.registry.publish', actorId: getUser(c).userId, targetType: kind, targetId: slug,
    details: { revision, consentRecorded: true } });
  return c.json({ success: true, data: { kind, slug, revision, status: 'published' } });
});

// Refuse a captured skill instead of approving it. Only a capture that still waits can be refused.
hermesRegistryRouter.post('/revisions/skill/:slug/:revision/reject', authMiddleware, requireRole('ADMIN'), async c => {
  const slug = parseInput(c.req.param('slug'), identity);
  const revision = parseInput(c.req.param('revision'), z.coerce.number().int().positive());
  const body = await parseBody(c, z.object({ reason: z.string().trim().min(1).max(500).optional() }).strict());
  const rejected = await rejectCapturedSkill(slug, revision, { reason: body.reason, rejectedBy: getUser(c).userId });
  await logAuditEvent({ action: 'hermes.registry.capture_reject', actorId: getUser(c).userId, targetType: 'hermes-skill', targetId: slug,
    details: { revision, sha256: rejected.sha256, host: rejected.sourceHost, capturedByInstallationId: rejected.capturedByInstallationId,
      ...optional('reason', body.reason) } });
  return c.json({ success: true, data: { kind: 'skill', slug, revision, status: 'rejected' } });
});

hermesRegistryRouter.put('/profile-groups/:profileId', authMiddleware, requireRole('ADMIN', 'OPERATOR'), async c => {
  const profileId = parseInput(c.req.param('profileId'), identity);
  const body = await parseBody(c, z.object({ groups: z.array(identity).max(32) }));
  const profile = await getDb().hermesProfile.findUnique({ where: { id: profileId }, include: { installation: true } });
  if (!profile || !isDeployHost(profile.installation.hostname.split('.')[0]!.toLowerCase()))
    throw new HttpError(403, 'REGISTRY_PULL_DISABLED', 'Profile is not on a named rollout host');
  let metadata: Record<string, unknown> = {};
  try { metadata = JSON.parse(profile.metadata) as Record<string, unknown>; } catch { /* replace malformed metadata */ }
  await getDb().hermesProfile.update({ where: { id: profileId }, data: { metadata: JSON.stringify({ ...metadata, groups: [...new Set(body.groups)] }) } });
  await logAuditEvent({ action: 'hermes.registry.target', actorId: getUser(c).userId, targetType: 'hermes-profile', targetId: profileId,
    details: { groups: body.groups } });
  return c.json({ success: true, data: { profileId, groups: body.groups } });
});

hermesRegistryRouter.get('/status', authMiddleware, async c => {
  const [targets, clients, revisions, inventory, coreRollouts] = await Promise.all([
    getDb().hermesRegistryTarget.findMany({ orderBy: { updatedAt: 'desc' } }),
    getDb().hermesRegistryClient.findMany({ select: { nodeId: true, installationId: true, canPull: true, canSubmit: true, enabled: true, revokedAt: true } }),
    getDb().hermesRegistryRevision.findMany({ select: { kind: true, slug: true, revision: true, sha256: true, status: true, sourceHost: true, publishedBy: true, createdAt: true }, orderBy: { createdAt: 'desc' }, take: 500 }),
    getDb().hermesRegistryInventory.findMany({ orderBy: { observedAt: 'desc' }, take: 1000 }),
    getDb().hermesCoreRollout.findMany({ include: { hosts: true }, orderBy: { createdAt: 'desc' }, take: 10 }),
  ]);
  return c.json({ success: true, data: { targets, clients, revisions, inventory, coreRollouts } });
});
