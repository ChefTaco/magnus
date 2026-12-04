import { afterEach, describe, expect, it, vi } from 'vitest';
const nodes = [
  { id: 'app', name: 'App', hostname: 'app.invalid', ipAddress: '10.1.0.1', port: 4100 },
  { id: 'db', name: 'Database', hostname: 'db.invalid', ipAddress: 'db.invalid', port: 4100 },
  { id: 'down', name: 'Unknown host', hostname: 'down.invalid', ipAddress: '10.1.0.3', port: 4100 },
];
const { findNodes } = vi.hoisted(() => ({ findNodes: vi.fn() }));
vi.mock('../db/index.js', () => ({ getDb: () => ({ node: { findMany: findNodes } }) }));
function pageFrom(inventory: typeof nodes) {
  findNodes.mockImplementation(async (args: { take: number; where: { id: { gt?: string } } }) =>
    inventory.filter(node => !args.where.id.gt || node.id > args.where.id.gt).slice(0, args.take));
}
vi.mock('../utils/env.js', () => ({ getNodeManagerSecret: () => 'test-node-secret' }));
vi.mock('node:dns/promises', () => ({
  lookup: (host: string) =>
    Promise.resolve([{ address: host === 'db.invalid' ? '10.1.0.2' : host, family: 4 }]),
}));
import { buildDependencyGraph } from './dependency-service.js';
afterEach(() => vi.unstubAllGlobals());
describe('partial network observations', () => {
  it('keeps healthy edges, resolves aliases and labels from the destination process', async () => {
    pageFrom(nodes);
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        if (url.includes('10.1.0.3')) return Promise.reject(new Error('unreachable'));
        return Promise.resolve(
          new Response(
            JSON.stringify(
              url.includes('db.invalid')
                ? {
                    listeningPorts: [{ port: 35432, protocol: 'tcp', process: 'postgres' }],
                    connections: [],
                  }
                : {
                    listeningPorts: [],
                    connections: [
                      {
                        localPort: 50000,
                        remoteIp: '::ffff:10.1.0.2',
                        remotePort: 35432,
                        state: 'ESTABLISHED',
                      },
                    ],
                  },
            ),
          ),
        );
      }),
    );
    const graph = await buildDependencyGraph();
    expect(graph.status).toBe('partial');
    expect(graph.nodes.find((n) => n.id === 'down')?.collection.status).toBe('unknown');
    expect(graph.edges).toContainEqual(
      expect.objectContaining({ from: 'app', to: 'db', service: 'postgres' }),
    );
  });
});

it('scans beyond 1,000 nodes with bounded agent fanout and accurate coverage', async () => {
  const inventory = Array.from({ length: 1_001 }, (_, n) => ({
    id: `fixture-${String(n).padStart(4, '0')}`, name: `Fixture ${n}`,
    hostname: `fixture-${n}.example.com`, ipAddress: `fixture-${n}.example.com`, port: 4100,
  }));
  pageFrom(inventory);
  let active = 0;
  let peak = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    peak = Math.max(peak, ++active);
    await new Promise<void>(resolve => setImmediate(resolve));
    active--;
    return url.includes('fixture-1000.')
      ? Response.json({}, { status: 503 })
      : Response.json({ listeningPorts: [], connections: [] });
  }));
  const graph = await buildDependencyGraph();
  expect(graph.nodes).toHaveLength(1_001);
  expect(graph.nodes.at(-1)).toMatchObject({ id: 'fixture-1000', collection: { status: 'unknown' } });
  expect(graph.status).toBe('partial');
  expect(peak).toBeLessThanOrEqual(32);
});
