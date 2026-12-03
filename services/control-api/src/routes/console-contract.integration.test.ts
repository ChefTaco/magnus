import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';

vi.mock('../queue/workers.js', () => ({ enqueueCommand: vi.fn(async () => undefined) }));

const API_SECRET = 'fixture-console-contract-api-secret-at-least-32';

/**
 * Parses real control API responses, produced from real database rows, with the
 * published browser contract. Fixtures alone would only prove the schema agrees
 * with itself: this catches a nullable column, a serialized date or an envelope
 * that the contract got wrong.
 */
describe.skipIf(!process.env['TEST_DATABASE_URL'])('browser contract against real responses', () => {
  const prefix = `contract-${randomUUID()}`;
  const nodeId = prefix;
  const softwareNodeId = `${prefix}-software`;
  const softwareData = {
    checkedAt: '2026-11-01T00:00:00.000Z',
    versions: { node: 'v24.22.3', npm: '11.19.1', python3: '3.12.3', redis: null, docker: '29.0.0', tailscale: null, 'magnus-agent': '3.0.3' },
    packageUpdates: { supported: true, pending: 4, source: 'local-package-cache', cacheRefreshedAt: null },
  };
  const agentRequests: Array<{ method: string; path: string; authenticated: boolean }> = [];
  let agent: Server | undefined;
  const commandId = `${prefix}-command`;
  const cronId = `${prefix}-cron`;
  const runId = `${prefix}-run`;
  const anomalyId = `${prefix}-anomaly`;
  const ruleId = `${prefix}-rule`;
  const conversationId = `${prefix}-conversation`;
  const webhookId = `${prefix}-webhook`;
  const operationId = randomUUID();
  let home: string;
  let db: ReturnType<typeof import('../db/index.js')['getDb']>;
  let app: typeof import('../server.js')['app'];
  let contract: typeof import('@hivemagnus/magnus-contracts/browser');

  beforeAll(async () => {
    const url = process.env['TEST_DATABASE_URL']!;
    if (!new URL(url).pathname.startsWith('/magnus_ideas')) throw new Error('Disposable magnus_ideas database required');
    process.env['DATABASE_URL'] = url;
    home = mkdtempSync(join(tmpdir(), 'magnus-contract-'));
    vi.stubEnv('MAGNUS_HOME', home);
    vi.stubEnv('API_SECRET', API_SECRET);
    vi.stubEnv('AUDIT_HMAC_SECRET', 'fixture-console-contract-audit-at-least-32');
    vi.stubEnv('CREDENTIAL_ROTATION_KEY', 'fixture-console-contract-rotation-at-least-32');
    vi.stubEnv('NODE_MANAGER_SECRET', 'fixture-console-contract-node-manager-at-least-32');
    vi.stubEnv('MAGNUS_HERMES_ENABLED', 'true');
    vi.stubEnv('WEBHOOK_ENCRYPTION_KEY', 'fixture-console-contract-webhook-key-at-least-32');
    // No outbound delivery: the only webhook target in this suite is not on this list.
    vi.stubEnv('WEBHOOK_ALLOWED_ORIGINS', 'https://allowed.example.com');
    db = (await import('../db/index.js')).getDb();
    app = (await import('../server.js')).app;
    contract = await import('@hivemagnus/magnus-contracts/browser');

    // Exercise the real route, node lookup, signed SDK request and response parser.
    // This fixture serves metadata only; any command or unexpected request fails.
    const { nodeAudience, readNodeAuthHeaders, verifyNodeRequest } = await import('../security/node-request-auth.js');
    const { serverPublicKeys } = await import('../services/node-server-key.js');
    agent = createServer((request, response) => {
      const headers = readNodeAuthHeaders(name => request.headers[name] as string | undefined);
      const key = headers && headers !== 'MALFORMED' ? serverPublicKeys().find(value => value.keyId === headers.keyId) : undefined;
      const authenticated = !!(headers && headers !== 'MALFORMED' && key && verifyNodeRequest({ headers, publicKey: key.publicKey,
        expectedNodeId: softwareNodeId, audiences: [nodeAudience(softwareNodeId)], method: request.method!, pathWithQuery: request.url!, body: '' }).ok);
      agentRequests.push({ method: request.method!, path: request.url!, authenticated });
      response.setHeader('content-type', 'application/json');
      if (!authenticated || request.method !== 'GET' || request.url !== '/api/v1/health/software') {
        response.writeHead(authenticated ? 404 : 401).end(JSON.stringify({ success: false }));
        return;
      }
      response.end(JSON.stringify({ success: true, data: softwareData }));
    });
    await new Promise<void>(resolve => agent!.listen(0, '127.0.0.1', resolve));
    await db.node.create({ data: { id: softwareNodeId, name: `${prefix}-software`, hostname: 'software.example.com',
      ipAddress: '127.0.0.1', port: (agent.address() as AddressInfo).port, os: 'linux', arch: 'x64',
      token: `node-${randomUUID()}`, status: 'ONLINE' } });

    const now = new Date();
    await db.node.create({ data: {
      id: nodeId, name: prefix, hostname: `${prefix}.example.com`, ipAddress: '192.0.2.10', os: 'linux', arch: 'x64',
      token: `node-${randomUUID()}`, status: 'ONLINE', lastHeartbeatAt: now, tags: '["fixture"]', metadata: '{"fixture":true}',
    } });
    await db.agent.create({ data: { nodeId, version: '1.2.3', status: 'RUNNING', capabilities: '[]' } });
    // Per-node credentials: a bound key, a refused binding waiting for an administrator, and counted shared-secret use.
    const { generateSigningKey } = await import('../security/node-request-auth.js');
    const [bound, pendingKey] = [generateSigningKey(), generateSigningKey()];
    await db.nodeCredential.create({ data: { nodeId, keyId: bound.keyId, publicKey: bound.publicKey, origin: 'LEGACY_UPGRADE',
      boundFqdn: `${prefix}.example.com`, evidenceSigning: true, evidenceSigningAt: now } });
    await db.nodePendingBinding.create({ data: { nodeId, keyId: pendingKey.keyId, publicKey: pendingKey.publicKey, fqdn: `${prefix}.example.com`,
      peerAddress: '198.51.100.20', recordedAddress: '192.0.2.10' } });
    await db.nodeLegacyCredentialUse.create({ data: { nodeId, channel: 'outbound', count: 3, lastDetail: 'GET /api/v1/files' } });
    await db.healthSnapshot.create({ data: {
      nodeId, cpuUsagePercent: 12.5, cpuCores: 4, cpuLoadAverage: '[0.1,0.2,0.3]', memoryTotalBytes: 8_000_000_000n,
      memoryUsedBytes: 4_000_000_000n, memoryPercent: 50, swapTotalBytes: 0n, swapUsedBytes: 0n,
      disks: JSON.stringify([{ mountPoint: '/', totalBytes: 100, usedBytes: 50, freeBytes: 50, usagePercent: 50, filesystem: '/dev/sda1' }]),
      network: '[]', services: '[]',
    } });
    await db.gpuSnapshot.create({ data: { nodeId, sampledAt: now, status: 'ok', sampleIntervalSeconds: 60, devices: JSON.stringify([
      { index: 0, vendor: 'nvidia', name: 'Fixture GPU', uuid: null, utilizationPercent: 10, fanPercent: null, temperatureCelsius: 40 },
    ]) } });
    await db.remoteCommand.create({ data: { id: commandId, nodeId, command: '/usr/bin/true', args: '[]', environment: '{}', idempotencyKey: commandId, createdBy: 'alice', status: 'COMPLETED', completedAt: now } });
    await db.commandResult.create({ data: { commandId, exitCode: 0, stdout: 'ok', stderr: '', durationMs: 5 } });
    await db.cronJob.create({ data: { id: cronId, nodeId, name: prefix, schedule: '0 * * * *', command: '/usr/bin/true', args: '[]', environment: '{}', createdBy: 'alice' } });
    await db.cronJobExecution.create({ data: { cronJobId: cronId, nodeId, exitCode: 0, stdout: '', stderr: '', durationMs: 1, completedAt: now } });
    await db.logEntry.create({ data: { nodeId, source: 'agent', level: 'info', message: 'fixture message', metadata: '{}' } });
    await db.executionRun.create({ data: {
      id: runId, type: 'rollout', status: 'completed', rolloutStrategy: 'rolling', totalNodes: 1, completedNodes: 1, failedNodes: 0,
      createdBy: 'alice', metadata: JSON.stringify({ command: '/usr/bin/true', args: [] }),
      targets: { create: [{ nodeId, status: 'completed', evidence: '{}' }] },
    } });
    const installation = await db.hermesInstallation.create({ data: { hostname: `${prefix}.example.com`, nodeId, metadata: '{}', rawStatus: '{}', dashboardHost: '127.0.0.1' } });
    const hermesProfile = await db.hermesProfile.create({ data: { installationId: installation.id, name: 'default', profileHome: '/opt/hermes', capabilities: '{}', envStatus: '{}', metadata: '{}' } });
    // A skill this installation captured, waiting for an administrator: one text file and one executable.
    const skillFile = (path: string, text: string, mode: number) => { const bytes = Buffer.from(text);
      return { path, contentBase64: bytes.toString('base64'), sha256: createHash('sha256').update(bytes).digest('hex'), mode }; };
    const artifactJson = JSON.stringify({ format: 'magnus-hermes-skill-v1', installPath: prefix, files: [
      skillFile('SKILL.md', '---\nname: fixture\ndescription: Fixture skill\n---\n# Fixture\n', 420), skillFile('scripts/run.sh', '#!/bin/sh\necho fixture\n', 493)] });
    await db.hermesRegistryRevision.create({ data: { kind: 'skill', slug: prefix, revision: 1, sha256: createHash('sha256').update(artifactJson).digest('hex'),
      artifactJson, status: 'needs-consent', sourceHost: prefix, publishedBy: `node:${installation.id}`,
      metadataJson: JSON.stringify({ tags: ['fixture'], authorProfileId: hermesProfile.id, capturedByInstallationId: installation.id, admissionReason: 'capture-review' }) } });
    await db.role.create({ data: { id: prefix, name: prefix, description: 'Fixture role', envConfig: '{"FIXTURE_VALUE":"visible-to-any-role"}' } });
    await db.ardentAgentOperation.create({ data: { id: operationId, kind: 'deploy', nodeId, profile: 'lead', status: 'failed', error: 'config-save: fixture',
      requestJson: JSON.stringify({ nodeId, profile: 'lead', apiPort: 9911, soul_md: '# Soul', identity_md: '# Identity', model: { emberpath_alias: 'general' }, skills: [], hivemem: true }),
      stepsJson: JSON.stringify([{ name: 'profile-create', status: 'succeeded', startedAt: now.toISOString(), finishedAt: now.toISOString(), receipt: { apiPort: 9911 }, error: null },
        { name: 'config-save', status: 'failed', startedAt: now.toISOString(), finishedAt: now.toISOString(), receipt: null, error: 'fixture' }]),
      createdBy: 'alice', completedAt: now } });
    await (await import('../services/audit-service.js')).logAuditEvent({ action: 'cron.update', actorId: 'alice', targetType: 'cron', targetId: cronId, details: { fixture: true } });

    await db.anomalyEvent.create({ data: { id: anomalyId, nodeId, metric: 'disk', value: 91, zScore: 3.2, mean: 40, stdDev: 5, severity: 'warning' } });
    await db.remediationRule.create({ data: { id: ruleId, name: ruleId, agentDefinitionId: 'diagnostics.v1', createdBy: 'alice' } });
    await db.remediationExecution.create({ data: { ruleId, anomalyEventId: anomalyId, nodeId, status: 'skipped', input: '{}', output: null } });
    await db.notification.create({ data: { type: 'node.offline', severity: 'warning', title: prefix, message: 'fixture', nodeId, nodeName: prefix, metadata: '{"fixture":true}' } });
    await db.aiConversation.create({ data: { id: conversationId, title: prefix, type: 'chat', createdBy: 'system', messages: { create: [{ role: 'assistant', content: 'fixture' }] } } });
    const { encryptWebhookCredential } = await import('../services/webhook-security.js');
    await db.webhookEndpoint.create({ data: {
      id: webhookId, name: prefix, url: encryptWebhookCredential('https://hooks.example.com/fixture?token=fixture-value', webhookId, 'url'),
      secret: encryptWebhookCredential('fixture-signing-value', webhookId, 'secret'), headers: encryptWebhookCredential('{}', webhookId, 'headers'), events: '[]', createdBy: 'alice',
      deliveries: { create: [{ id: `${webhookId}-delivery`, event: 'node.offline', payload: '{}', status: 'failed', httpStatus: 500, attempts: 1 }] },
    } });
    // A short probe primes the five-minute topology cache, so reading it waits for nothing.
    await call('POST', '/topology/scan', { probeTimeoutMs: 50 });
  }, 60_000);

  afterAll(async () => {
    if (db) {
      await db.executionRun.deleteMany({ where: { id: runId } });
      await db.ardentAgentOperation.deleteMany({ where: { id: operationId } });
      await db.remediationExecution.deleteMany({ where: { rule: { name: { startsWith: prefix } } } });
      await db.remediationRule.deleteMany({ where: { name: { startsWith: prefix } } });
      await db.notification.deleteMany({ where: { nodeName: prefix } });
      await db.aiConversation.deleteMany({ where: { id: conversationId } });
      await db.webhookEndpoint.deleteMany({ where: { name: { startsWith: prefix } } });
      await db.notificationPreference.deleteMany({ where: { category: prefix } });
      await db.hermesRegistryRevision.deleteMany({ where: { slug: prefix } });
      await db.hermesInstallation.deleteMany({ where: { nodeId } });
      await db.role.deleteMany({ where: { id: prefix } });
      await db.maintenanceWindow.deleteMany({ where: { reason: { startsWith: prefix } } });
      await db.libraryFile.deleteMany({ where: { name: { startsWith: prefix } } });
      await db.node.deleteMany({ where: { id: { in: [nodeId, softwareNodeId] } } });
      await (await import('../db/index.js')).disconnectDb();
    }
    if (agent) await new Promise<void>((resolve, reject) => agent!.close(error => error ? reject(error) : resolve()));
    if (home) rmSync(home, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  async function call(method: string, path: string, body?: unknown) {
    const response = await app.request(`/api/v1${path}`, {
      method,
      headers: { 'x-api-secret': API_SECRET, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, json: await response.json() as unknown };
  }

  function expectParses(label: string, schema: z.ZodType | null, json: unknown) {
    if (!schema) throw new Error(`${label} has no response schema`);
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new Error(`${label} does not match its contract: ${JSON.stringify(parsed.error.issues.slice(0, 5))}\n${JSON.stringify(json).slice(0, 800)}`);
    return parsed.data;
  }

  // Reads that touch a live agent or a model provider cannot run here.
  const GET_PATHS: Record<string, string> = {
    '/console/session': '/console/session',
    '/stats/overview': '/stats/overview',
    '/nodes/tailscale/summary': '/nodes/tailscale/summary',
    '/assistant/insights/pins': '/assistant/insights/pins',
    '/ops/dependency-health': '/ops/dependency-health',
    '/orchestra/installations': '/orchestra/installations',
    '/orchestra/profiles': '/orchestra/profiles',
    '/hermes/summary': '/hermes/summary',
    '/hermes-registry/held-captures': '/hermes-registry/held-captures',
    '/hermes-registry/revisions/{kind}/{slug}/{revision}': `/hermes-registry/revisions/skill/${prefix}/1`,
    '/heartbeat/stream/stats': '/heartbeat/stream/stats',
    '/ops/readiness': '/ops/readiness',
    '/nodes': '/nodes?pageSize=100',
    '/nodes/system-updates/summary': '/nodes/system-updates/summary',
    '/health': '/health',
    '/self-update/version': '/self-update/version',
    '/self-update/status': '/self-update/status',
    '/system/installation': '/system/installation',
    '/agents/upgrade/eligibility': '/agents/upgrade/eligibility',
    '/nodes/{nodeId}': `/nodes/${nodeId}`,
    '/nodes/{nodeId}/gpu': `/nodes/${nodeId}/gpu`,
    '/nodes/{nodeId}/health': `/nodes/${nodeId}/health`,
    '/nodes/{nodeId}/software': `/nodes/${softwareNodeId}/software`,
    '/nodes/{nodeId}/health/history': `/nodes/${nodeId}/health/history`,
    '/nodes/{nodeId}/health/timeseries': `/nodes/${nodeId}/health/timeseries`,
    '/health/{nodeId}/forecast': `/health/${nodeId}/forecast`,
    '/hermes/installations': '/hermes/installations',
    '/roles': '/roles',
    '/roles/applications/list': '/roles/applications/list',
    '/commands': '/commands',
    '/commands/{commandId}': `/commands/${commandId}`,
    '/commands/{commandId}/result': `/commands/${commandId}/result`,
    '/cron': '/cron',
    '/cron/{cronId}': `/cron/${cronId}`,
    '/library/files': '/library/files',
    '/audit/days': '/audit/days',
    '/audit': '/audit',
    '/ops/incident-summary': `/ops/incident-summary?nodeId=${nodeId}`,
    '/ops/timeline': '/ops/timeline',
    '/ops/lessons': '/ops/lessons?query=fixture',
    '/rollouts': '/rollouts',
    '/rollouts/{id}': `/rollouts/${runId}`,
    '/ops/applications': '/ops/applications',
    '/ops/maintenance': '/ops/maintenance',
    '/ops/capacity-advice': '/ops/capacity-advice',
    '/dependencies': '/dependencies',
    '/skills': '/skills',
    '/anomalies': `/anomalies?nodeId=${nodeId}`,
    '/anomalies/summary': '/anomalies/summary',
    '/anomalies/event/{id}/correlation': `/anomalies/event/${anomalyId}/correlation`,
    '/remediation/rules': '/remediation/rules',
    '/remediation/executions': `/remediation/executions?nodeId=${nodeId}`,
    '/notifications': `/notifications?nodeId=${nodeId}`,
    '/notifications/unread-count': '/notifications/unread-count',
    '/notifications/preferences': '/notifications/preferences',
    '/hive/events': '/hive/events?limit=200',
    '/ops/retention': '/ops/retention',
    '/assistant/conversations': '/assistant/conversations',
    '/webhooks': '/webhooks',
    '/webhooks/{id}': `/webhooks/${webhookId}`,
    '/webhooks/{id}/deliveries': `/webhooks/${webhookId}/deliveries`,
    '/topology': '/topology',
    '/ardent/agents/operations/{id}': `/ardent/agents/operations/${operationId}`,
    // Nothing is configured here, so every dependency is missing with source none (and nothing is probed).
    '/ardent/dependencies': '/ardent/dependencies',
    '/agents/{agentRef}/identity': `/agents/${nodeId}~default/identity`,
    '/node-credentials/downgrade-check': `/node-credentials/downgrade-check?nodeId=${nodeId}&to=2.9.1`,
    '/node-credentials/summary': '/node-credentials/summary',
    '/node-credentials/pending-bindings': '/node-credentials/pending-bindings',
    '/nodes/{nodeId}/credentials': `/nodes/${nodeId}/credentials`,
  };
  const NOT_RUN_HERE = new Set([
    '/assistant/insights', // model provider
    '/events/stream', '/logs/stream', // streams
    '/ardent/installations/{nodeId}/profiles/{name}/tasks/{taskId}/stream', // stream from a live agent
    '/agents/upgrade/runs/{id}', // needs a run
    '/ardent/agents/operations/{id}/stream', // stream
    '/files/read', '/ops/storage-evidence/{nodeId}', // live agent
    '/library/files/{fileId}', '/ops/incidents/{id}/evidence', // covered below
    '/agents/identity', // needs an Ardent HiveMem enrollment; agent-identity.test.ts covers it
  ]);

  it('covers every GET route in the contract', () => {
    const reads = contract.magnusBrowserRoutes.filter((route) => route.method === 'GET').map((route) => route.path);
    expect(reads.filter((path) => !GET_PATHS[path] && !NOT_RUN_HERE.has(path))).toEqual([]);
  });

  it('parses every read', async () => {
    const failures: string[] = [];
    for (const [routePath, concrete] of Object.entries(GET_PATHS)) {
      const route = contract.magnusBrowserRoutes.find((value) => value.method === 'GET' && value.path === routePath)!;
      const { status, json } = await call('GET', concrete);
      if (status !== 200) { failures.push(`GET ${concrete} answered ${status}: ${JSON.stringify(json).slice(0, 300)}`); continue; }
      try { expectParses(`GET ${routePath}`, route.response, json); } catch (error) { failures.push((error as Error).message); }
    }
    expect(failures).toEqual([]);
  }, 60_000);

  it('carries real values through the new reads', async () => {
    const list = expectParses('GET /anomalies', contract.anomalyListResponseSchema, (await call('GET', `/anomalies?nodeId=${nodeId}`)).json) as { data: { anomalies: Array<{ id: string; node: { name: string } }> } };
    expect(list.data.anomalies).toMatchObject([{ id: anomalyId, node: { name: prefix } }]);
    const nodes = expectParses('GET /nodes', contract.nodeListResponseSchema, (await call('GET', '/nodes?pageSize=100')).json) as { data: Array<{ id: string; health: { memoryTotalBytes: number; timestamp: string } | null }> };
    expect(nodes.data.find((node) => node.id === nodeId)?.health).toMatchObject({ memoryTotalBytes: 8_000_000_000 });
    const topology = expectParses('GET /topology', contract.topologyResponseSchema, (await call('GET', '/topology')).json) as { data: { nodes: Array<{ id: string }> } };
    expect(topology.data.nodes.map((node) => node.id)).toContain(nodeId);
    const webhooks = await call('GET', '/webhooks');
    expect(JSON.stringify(webhooks.json)).not.toMatch(/fixture-signing-value|fixture-value/);
    const parsed = expectParses('GET /webhooks', contract.webhookListResponseSchema, webhooks.json) as { data: { endpoints: Array<{ id: string; url: string; secretConfigured: boolean }> } };
    expect(parsed.data.endpoints.find((endpoint) => endpoint.id === webhookId)).toMatchObject({ url: 'https://hooks.example.com', secretConfigured: true });
  });

  it('carries a waiting skill capture through its list, its review read and a rejection', async () => {
    const list = expectParses('GET /hermes-registry/held-captures', contract.heldCapturesResponseSchema, (await call('GET', '/hermes-registry/held-captures')).json) as
      { data: { total: number; captures: Array<{ slug: string }> } };
    expect(list.data.total).toBeGreaterThanOrEqual(1);
    expect(list.data.captures.find((capture) => capture.slug === prefix)).toMatchObject({ revision: 1, sourceHost: prefix, authorProfileName: 'default',
      tags: ['fixture'], installPath: prefix, files: [{ path: 'SKILL.md', mode: 420 }, { path: 'scripts/run.sh', mode: 493 }] });
    const review = expectParses('GET /hermes-registry/revisions/{kind}/{slug}/{revision}', contract.registryRevisionReviewResponseSchema,
      (await call('GET', `/hermes-registry/revisions/skill/${prefix}/1`)).json) as { data: { status: string; files: Array<{ path: string; text?: string }> } };
    expect(review.data).toMatchObject({ status: 'needs-consent', files: [{ path: 'SKILL.md', text: expect.stringContaining('Fixture skill') }, { path: 'scripts/run.sh', text: '#!/bin/sh\necho fixture\n' }] });
    const rejected = await call('POST', `/hermes-registry/revisions/skill/${prefix}/1/reject`, { reason: 'Fixture rejection' });
    expect(rejected.status).toBe(200);
    expectParses('POST /hermes-registry/revisions/skill/{slug}/{revision}/reject', contract.heldCaptureRejectResponseSchema, rejected.json);
    expect((await db.hermesRegistryRevision.findFirst({ where: { slug: prefix } }))?.status).toBe('rejected');
    expect((await call('POST', `/hermes-registry/revisions/skill/${prefix}/1/consent`, { evidence: 'Fixture evidence of at least twenty characters' })).status).toBe(409);
  });

  it('carries software metadata through a signed read without allocating a command', async () => {
    const before = await db.remoteCommand.count({ where: { nodeId: softwareNodeId } });
    agentRequests.length = 0;
    const { status, json } = await call('GET', `/nodes/${softwareNodeId}/software`);
    expect(status).toBe(200);
    expect(expectParses('GET /nodes/{nodeId}/software', contract.nodeSoftwareResponseSchema, json)).toEqual({ success: true, data: softwareData });
    expect(agentRequests).toEqual([{ method: 'GET', path: '/api/v1/health/software', authenticated: true }]);
    expect(await db.remoteCommand.count({ where: { nodeId: softwareNodeId } })).toBe(before);
  });

  it('parses the remediation, notification, webhook and topology writes', async () => {
    const created = await call('POST', '/remediation/rules', contract.createRemediationRuleRequestSchema.parse({ name: `${prefix}-created`, agentDefinitionId: 'diagnostics.v1' }));
    expect(created.status).toBe(201);
    const rule = expectParses('POST /remediation/rules', contract.remediationRuleResponseSchema, created.json) as { data: { id: string } };
    expectParses('PATCH /remediation/rules/{id}', contract.remediationRuleResponseSchema, (await call('PATCH', `/remediation/rules/${rule.data.id}`, contract.updateRemediationRuleRequestSchema.parse({ nodeFilter: null }))).json);
    const triggered = await call('POST', '/remediation/trigger', contract.triggerRemediationRequestSchema.parse({ anomalyEventId: anomalyId, ruleId: rule.data.id }));
    expect(triggered.status, JSON.stringify(triggered.json)).toBe(201);
    expectParses('POST /remediation/trigger', contract.triggerRemediationResponseSchema, triggered.json);
    // A rule that has executions keeps them: it is disabled, not deleted.
    const kept = await call('DELETE', `/remediation/rules/${rule.data.id}`);
    expect(kept.status).toBe(409);
    expectParses('DELETE /remediation/rules/{id} (with executions)', contract.apiErrorSchema, kept.json);
    const unused = await call('POST', '/remediation/rules', contract.createRemediationRuleRequestSchema.parse({ name: `${prefix}-unused`, agentDefinitionId: 'diagnostics.v1' }));
    const unusedRule = expectParses('POST /remediation/rules', contract.remediationRuleResponseSchema, unused.json) as { data: { id: string } };
    expectParses('DELETE /remediation/rules/{id}', contract.remediationRuleDeleteResponseSchema, (await call('DELETE', `/remediation/rules/${unusedRule.data.id}`)).json);
    const approval = await call('POST', '/remediation/executions/any/approve');
    expect(approval.status).toBe(403);
    expectParses('POST /remediation/executions/{id}/approve', contract.apiErrorSchema, approval.json);

    const preferences = await call('PUT', '/notifications/preferences', contract.updateNotificationPreferencesRequestSchema.parse({ preferences: [{ category: prefix, enabled: false }] }));
    expect(preferences.status).toBe(200);
    expectParses('PUT /notifications/preferences', contract.notificationPreferencesResponseSchema, preferences.json);
    const notifications = (await call('GET', `/notifications?nodeId=${nodeId}`)).json as { data: { notifications: Array<{ id: string }> } };
    expectParses('POST /notifications/read', contract.notificationsMarkedResponseSchema, (await call('POST', '/notifications/read', contract.markNotificationsReadRequestSchema.parse({ ids: [notifications.data.notifications[0]!.id] }))).json);
    expectParses('POST /notifications/read-all', contract.notificationsMarkedResponseSchema, (await call('POST', '/notifications/read-all')).json);

    // Refused by the allowlist before any connection, and still the published body with a 502.
    const test = await call('POST', `/webhooks/${webhookId}/test`);
    expect(test.status).toBe(502);
    expectParses('POST /webhooks/{id}/test', contract.webhookTestResponseSchema, test.json);
    const redelivered = await call('POST', `/webhooks/${webhookId}/deliveries/${webhookId}-delivery/redeliver`);
    expectParses('POST /webhooks/{id}/deliveries/{deliveryId}/redeliver', contract.webhookRedeliverResponseSchema, redelivered.json);
    expectParses('PATCH /webhooks/{id}', contract.webhookResponseSchema, (await call('PATCH', `/webhooks/${webhookId}`, contract.updateWebhookRequestSchema.parse({ active: false }))).json);
    const removable = `${prefix}-webhook-removable`;
    const { encryptWebhookCredential } = await import('../services/webhook-security.js');
    await db.webhookEndpoint.create({ data: { id: removable, name: removable, url: encryptWebhookCredential('https://hooks.example.com/x', removable, 'url'), headers: encryptWebhookCredential('{}', removable, 'headers'), events: '[]' } });
    expectParses('DELETE /webhooks/{id}', contract.webhookDeleteResponseSchema, (await call('DELETE', `/webhooks/${removable}`)).json);

    const scan = await call('POST', '/topology/scan', contract.topologyScanRequestSchema.parse({ probeTimeoutMs: 50 }));
    expectParses('POST /topology/scan', contract.topologyResponseSchema, scan.json);
  }, 60_000);

  it('never carries the node token through a cron update', async () => {
    const { status, json } = await call('PATCH', `/cron/${cronId}`, { description: 'updated' });
    expect(status).toBe(200);
    expect(JSON.stringify(json)).not.toMatch(/"token"/);
    expectParses('PATCH /cron/{cronId}', contract.cronUpdateResponseSchema, json);
  });

  it('parses writes that need no live agent', async () => {
    const library = await call('POST', '/library/files', contract.createLibraryFileRequestSchema.parse({ name: `${prefix}-file`, fileName: `${prefix}.md`, content: 'fixture' }));
    expect(library.status).toBe(201);
    const file = expectParses('POST /library/files', contract.libraryFileResponseSchema, library.json) as { data: { id: string } };
    expectParses('GET /library/files/{fileId}', contract.libraryFileResponseSchema, (await call('GET', `/library/files/${file.data.id}`)).json);
    expectParses('PATCH /library/files/{fileId}', contract.libraryFileResponseSchema, (await call('PATCH', `/library/files/${file.data.id}`, { content: 'updated' })).json);

    const startsAt = new Date(Date.now() + 60_000).toISOString();
    const endsAt = new Date(Date.now() + 3_600_000).toISOString();
    const maintenance = await call('POST', '/ops/maintenance', contract.createMaintenanceRequestSchema.parse({ reason: `${prefix} window`, nodeIds: [nodeId], startsAt, endsAt }));
    expect(maintenance.status).toBe(201);
    const window = expectParses('POST /ops/maintenance', contract.maintenanceWindowResponseSchema, maintenance.json) as { data: { id: string } };
    expectParses('POST /ops/maintenance/{id}/cancel', contract.maintenanceWindowResponseSchema, (await call('POST', `/ops/maintenance/${window.data.id}/cancel`)).json);

    const preview = await call('POST', '/commands', contract.dispatchCommandRequestSchema.parse({ idempotencyKey: `${prefix}-preview`, nodeIds: [nodeId], command: '/usr/bin/true', dryRun: true }));
    expect(preview.status).toBe(200);
    expectParses('POST /commands dry run', contract.commandDispatchResponseSchema, preview.json);

    const registered = await call('POST', '/nodes/register', contract.registerNodeRequestSchema.parse({ name: `${prefix}-new`, hostname: `${prefix}-new.example.com`, ipAddress: '192.0.2.11' }));
    expect(registered.status).toBe(201);
    const created = expectParses('POST /nodes/register', contract.registerNodeResponseSchema, registered.json) as { data: Record<string, unknown> & { nodeId: string } };
    expect(created.data).not.toHaveProperty('token');
    expectParses('PATCH /nodes/{nodeId}', contract.updateNodeResponseSchema, (await call('PATCH', `/nodes/${created.data.nodeId}`, { tags: ['fixture'] })).json);
    expectParses('DELETE /nodes/{nodeId}', contract.deleteNodeResponseSchema, (await call('DELETE', `/nodes/${created.data.nodeId}`)).json);

    const cron = await call('POST', '/cron', contract.createCronRequestSchema.parse({ nodeId, name: `${prefix}-created`, schedule: '0 * * * *', command: '/usr/bin/true' }));
    expect(cron.status).toBe(201);
    const job = expectParses('POST /cron', contract.cronCreateResponseSchema, cron.json) as { data: { id: string } };
    expectParses('DELETE /cron/{cronId}', contract.cronDeleteResponseSchema, (await call('DELETE', `/cron/${job.data.id}`)).json);

    const logs = await call('POST', '/logs/query', contract.logQueryRequestSchema.parse({ nodeId }));
    expect(logs.status).toBe(200);
    expectParses('POST /logs/query', contract.logQueryResponseSchema, logs.json);

    expectParses('POST /commands/{commandId}/cancel refused', contract.apiErrorSchema, (await call('POST', `/commands/${commandId}/cancel`, {})).json);
  }, 60_000);

  it('parses the node key revoke and reset, with their consequences', async () => {
    // The reset back to the shared secret exists only under an explicit (deprecated) compat; enforce is the default.
    vi.stubEnv('NODE_AUTH_MODE', 'compat');
    const keys = expectParses('GET /nodes/{nodeId}/credentials', contract.nodeCredentialsResponseSchema, (await call('GET', `/nodes/${nodeId}/credentials`)).json) as
      { data: Array<{ keyId: string; status: string }> };
    expect(keys.data).toMatchObject([{ status: 'ACTIVE' }]);
    const revoke = await call('POST', `/nodes/${nodeId}/credentials/revoke`, contract.nodeCredentialRevokeRequestSchema.parse({ keyId: keys.data[0]!.keyId, reason: `${prefix} contract` }));
    expect(revoke.status, JSON.stringify(revoke.json)).toBe(200);
    expect(expectParses('POST /nodes/{nodeId}/credentials/revoke', contract.nodeCredentialRevokeResponseSchema, revoke.json)).toMatchObject({
      data: { revoked: 1, state: 'revoked', agentRefused: true, sharedSecretAccepted: false, resetAvailable: true } });
    const again = await call('POST', `/nodes/${nodeId}/credentials/revoke`, {});
    expect(again.status).toBe(404);
    expect(expectParses('POST /nodes/{nodeId}/credentials/revoke refused', contract.apiErrorSchema, again.json)).toMatchObject({ error: { code: 'NODE_CREDENTIAL_NOT_FOUND' } });
    const reset = await call('POST', `/nodes/${nodeId}/credentials/reset`, contract.nodeCredentialResetRequestSchema.parse({ reason: `${prefix} rollback` }));
    expect(reset.status, JSON.stringify(reset.json)).toBe(200);
    expect(expectParses('POST /nodes/{nodeId}/credentials/reset', contract.nodeCredentialResetResponseSchema, reset.json)).toMatchObject({
      data: { removed: 1, state: 'none', sharedSecretAccepted: true } });
    const { queryAuditEvents } = await import('../services/audit-service.js');
    const [revoked, removed] = await Promise.all(['node.credential.revoke', 'node.credential.reset'].map(async (action) =>
      (await queryAuditEvents({ action, pageSize: 200 })).events.find((event) => event.targetId === nodeId)));
    expect(revoked).toMatchObject({ actorId: 'system', details: { reason: `${prefix} contract`, agentRefused: true } });
    expect(removed).toMatchObject({ actorId: 'system', details: { reason: `${prefix} rollback`, removed: 1 } });
  }, 60_000);
});
