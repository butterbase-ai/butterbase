import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';
import fp from 'fastify-plugin';

vi.mock('../admin-auth.js', () => ({ requireAdmin: vi.fn() }));
vi.mock('../../services/region-resolver.js', () => ({
  fanOutQuery: vi.fn(),
  fanOutRuntimeRegions: vi.fn(),
  getRuntimeDbForApp: vi.fn(),
}));

import { requireAdmin } from '../admin-auth.js';
import { fanOutQuery } from '../../services/region-resolver.js';
import { adminRoutes } from '../admin.js';

const mockRequireAdmin = vi.mocked(requireAdmin);
const mockFanOutQuery = vi.mocked(fanOutQuery);

async function makeApp() {
  const app = Fastify({ logger: false });
  await app.register(fp(async (i: any) => { i.decorate('controlDb', { query: vi.fn() }); }, { name: 'shim' }));
  await app.register(adminRoutes);
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockRequireAdmin.mockResolvedValue('admin-uid');
});

describe('GET /admin/ai-usage/users/:id/calls', () => {
  it('merges regions newest first, parses numerics and trims to limit', async () => {
    mockFanOutQuery.mockResolvedValue([
      { id: 'a', created_at: '2026-12-16T10:00:00Z', model: 'm1', charged_credits_usd: '0.12', provider_cost_usd: '0.10', markup_pct: '20' },
      { id: 'b', created_at: '2026-12-17T10:00:00Z', model: 'm2', charged_credits_usd: '1.20', provider_cost_usd: null, markup_pct: '20' },
      { id: 'c', created_at: '2026-12-15T10:00:00Z', model: 'm1', charged_credits_usd: '0.01', provider_cost_usd: '0.01', markup_pct: null },
    ] as any);
    const app = await makeApp();
    const res = await app.inject({ method: 'GET', url: '/admin/ai-usage/users/u1/calls?limit=2&from=2026-12-01&to=2026-12-31' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.count).toBe(2);
    expect(body.calls.map((c: any) => c.id)).toEqual(['b', 'a']);
    expect(body.calls[0].charged_credits_usd).toBe(1.2);
    expect(body.calls[0].provider_cost_usd).toBeNull();
    const [sql, params] = mockFanOutQuery.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('FROM ai_usage_logs');
    expect(sql).toContain('user_id = $1');
    expect(params).toEqual(['u1', '2026-12-01', '2026-12-31', 2]);
  });

  it('caps limit at 5000', async () => {
    mockFanOutQuery.mockResolvedValue([] as any);
    const app = await makeApp();
    await app.inject({ method: 'GET', url: '/admin/ai-usage/users/u1/calls?limit=99999' });
    const [, params] = mockFanOutQuery.mock.calls[0] as [string, unknown[]];
    expect(params).toEqual(['u1', 5000]);
  });
});
