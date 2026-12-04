/**
 * dependencies.ts — Node dependency mapping routes.
 *
 * GET  /dependencies          — cached dependency graph
 * POST /dependencies/scan     — force fresh dependency scan
 */

import { Hono } from 'hono';
import type { AppVariables } from '../types/index.js';
import { authMiddleware, getUser, requireRole } from '../middleware/auth.js';
import { buildDependencyGraph, type DependencyGraph } from '../services/dependency-service.js';

export const dependenciesRouter = new Hono<AppVariables>();

dependenciesRouter.use('*', authMiddleware);

// ── In-memory cache (10 min TTL) ──
let cachedGraph: DependencyGraph | null = null;
let cacheExpiry = 0;
const CACHE_TTL_MS = 10 * 60 * 1000;
let inFlight: Promise<DependencyGraph> | undefined;

function refreshGraph(): Promise<DependencyGraph> {
  inFlight ??= buildDependencyGraph().then(graph => {
    cachedGraph = graph;
    cacheExpiry = Date.now() + CACHE_TTL_MS;
    return graph;
  }).finally(() => { inFlight = undefined; });
  return inFlight;
}

/**
 * GET /dependencies
 * Return the current dependency graph (cached for 10 min).
 */
dependenciesRouter.get('/', async (c) => {
  const graph = cachedGraph && Date.now() <= cacheExpiry ? cachedGraph : await refreshGraph();
  // The plugin read credential may observe topology, but never receives node
  // IPs, process names, PIDs, or port-level connection details.
  if (getUser(c).userId.startsWith('service:magnus-plugin-read:')) {
    return c.json({ success: true, data: {
      discoveredAt: graph.discoveredAt,
      status: graph.status,
      nodes: graph.nodes.map(({ id, name, collection }) => ({ id, name, collection: {
        status: collection.status, observedAt: collection.observedAt,
        reason: collection.status === 'unknown' ? 'collection_unavailable' : null,
      } })),
      edges: graph.edges.map(({ from, to, service, connectionCount }) =>
        ({ from, to, service, connectionCount })),
    } });
  }
  return c.json({ success: true, data: graph });
});

/**
 * POST /dependencies/scan
 * Force a fresh dependency scan.
 */
dependenciesRouter.post('/scan', requireRole('ADMIN', 'OPERATOR'), async (c) => {
  return c.json({ success: true, data: await refreshGraph() });
});
