import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';
import specialPricingRoutes from './special-pricing.js';

const fanOutQuery = vi.hoisted(() => vi.fn());
vi.mock('../../services/region-resolver.js', () => ({ fanOutQuery }));
vi.mock('../../services/redis.js', () => ({ getRedisClient: () => ({}) }));
const readCatalogEntry = vi.hoisted(() => vi.fn());
vi.mock('../../services/ai-router/catalog.js', () => ({ readCatalogEntry }));

function makeControlDbMock(handlers: (sql: string, params: unknown[]) => { rows: any[]; rowCount?: number } | null) {
  const query = vi.fn().mockImplementation(async (sql: string, params: unknown[]) => {
    const r = handlers(sql, params);
    return r ?? { rows: [], rowCount: 0 };
  });
  return { query, connect: vi.fn().mockResolvedValue({ query, release: vi.fn() }) };
}

async function makeApp(controlDb: any, isAdmin = true) {
  const app = Fastify({ logger: false });
  const fp = (await import('fastify-plugin')).default;
  await app.register(fp(async (i: any) => {
    const original = controlDb.query;
    controlDb.query = vi.fn().mockImplementation(async (sql: string, params: unknown[]) => {
      if (sql.includes('FROM platform_users') && sql.includes('is_admin')) {
        return { rows: [{ id: 'admin-uid', email: 'admin@example.com', display_name: null, is_admin: isAdmin }] };
      }
      return original(sql, params);
    });
    i.decorate('controlDb', controlDb);
    i.decorate('authProvider', { async verifyJwt() { return { sub: 'sub-1' }; } });
  }, { name: 'shim' }));
  await app.register(specialPricingRoutes);
  return app;
}

const AUTH = { authorization: 'Bearer ok' };

describe('/admin/special-pricing', () => {
  beforeEach(() => vi.clearAllMocks());

  it('rejects non-admin with 403', async () => {
    const app = await makeApp(makeControlDbMock(() => null), false);
    const r = await app.inject({ method: 'GET', url: '/admin/special-pricing', headers: AUTH });
    expect(r.statusCode).toBe(403);
  });

  const G1 = '00000000-0000-0000-0000-0000000000a1';
  const fkError = () => { throw Object.assign(new Error('fk'), { code: '23503' }); };

  it('GET returns each group with its rates and organizations', async () => {
    const db = makeControlDbMock((sql) => {
      if (sql.includes('FROM organizations')) return { rows: [{ id: 'org-1', name: 'Acme', special_pricing: true, group_id: G1 }] };
      if (sql.includes('FROM special_pricing_groups')) return { rows: [{ id: 'd', name: 'Default' }, { id: G1, name: 'Gold' }] };
      if (sql.includes('FROM special_pricing_group_rates')) return { rows: [{ group_id: 'd', canonical_model_id: 'a/b', markup_pct: 12 }] };
      return null;
    });
    const r = await (await makeApp(db)).inject({ method: 'GET', url: '/admin/special-pricing', headers: AUTH });
    expect(r.json()).toEqual({
      groups: [
        { id: 'd', name: 'Default', rates: [{ canonical_model_id: 'a/b', markup_pct: 12 }], organizations: [] },
        { id: G1, name: 'Gold', rates: [], organizations: [{ id: 'org-1', name: 'Acme', special_pricing: true }] },
      ],
    });
  });

  describe('groups', () => {
    const URL = '/admin/special-pricing/groups';

    it.each([[' Gold ', 201], ['Taken', 409], ['  ', 400], [undefined, 400]])('POST %j returns %i', async (name, status) => {
      const db = makeControlDbMock((sql, p) =>
        sql.includes('INSERT INTO special_pricing_groups') && p[0] === 'Gold' ? { rows: [{ id: G1, name: p[0] }] } : null);
      const r = await (await makeApp(db)).inject({ method: 'POST', url: URL, headers: AUTH, payload: { name } });
      expect(r.statusCode).toBe(status);
    });

    it.each([
      [G1, 15, 200], [G1, 0, 200], [G1, null, 200], [G1, 201, 400], [G1, '5', 400], [G1, undefined, 400],
      ['not-a-uuid', 5, 404],
    ])('PATCH %s default markup %j returns %i', async (id, default_markup_pct, status) => {
      let params: unknown[] = [];
      const db = makeControlDbMock((q, p) => {
        if (!q.includes('UPDATE special_pricing_groups')) return null;
        params = p;
        return { rows: [{ id }] };
      });
      const r = await (await makeApp(db)).inject({
        method: 'PATCH', url: `${URL}/${id}`, headers: AUTH, payload: { default_markup_pct },
      });
      expect(r.statusCode).toBe(status);
      if (status === 200) expect(params).toEqual([G1, default_markup_pct, 'admin-uid']);
    });

    it.each([
      ['deletes an unused group', () => ({ rows: [], rowCount: 1 }), 204],
      ['404s for the default or an unknown group', () => ({ rows: [], rowCount: 0 }), 404],
      ['409s while organizations are in it', fkError, 409],
    ])('DELETE %s', async (_name, result, status) => {
      const db = makeControlDbMock((sql) => (sql.includes('DELETE FROM special_pricing_groups') ? result() : null));
      const r = await (await makeApp(db)).inject({ method: 'DELETE', url: `${URL}/${G1}`, headers: AUTH });
      expect(r.statusCode).toBe(status);
    });

    it('PUT rate saves it for that group', async () => {
      let saved: unknown[] = [];
      const db = makeControlDbMock((sql, params) => {
        if (!sql.includes('INSERT INTO special_pricing_group_rates')) return null;
        saved = params;
        return { rows: [{ canonical_model_id: params[1] }] };
      });
      const r = await (await makeApp(db)).inject({
        method: 'PUT', url: `${URL}/${G1}/rates`, headers: AUTH, payload: { canonical_model_id: 'a/b', markup_pct: 0 },
      });
      expect(r.statusCode).toBe(200);
      expect(saved).toEqual([G1, 'a/b', 0, 'admin-uid']);
    });

    it.each([
      [{ markup_pct: 10 }, 400], [{ canonical_model_id: 'a/b', markup_pct: 201 }, 400],
      [{ canonical_model_id: 'a/b', markup_pct: null }, 400],
      [{ canonical_model_id: 'a/b', markup_pct: 10 }, 404], // mock returns no group row
    ])('PUT rate %j returns %i', async (payload, status) => {
      const app = await makeApp(makeControlDbMock(() => null));
      const r = await app.inject({ method: 'PUT', url: `${URL}/${G1}/rates`, headers: AUTH, payload });
      expect(r.statusCode).toBe(status);
    });

    it('DELETE rate is scoped to the group', async () => {
      const db = makeControlDbMock((sql, params) =>
        sql.includes('DELETE FROM special_pricing_group_rates')
          ? { rows: [], rowCount: params[0] === G1 && params[1] === 'a/b' ? 1 : 0 } : null);
      const app = await makeApp(db);
      const del = (id: string) => app.inject({ method: 'DELETE', url: `${URL}/${id}/rates?model=a%2Fb`, headers: AUTH });
      expect((await del(G1)).statusCode).toBe(204);
      expect((await del(G1.replace('a1', 'a2'))).statusCode).toBe(404);
    });
  });

  it('model costs compare summed cost with the OpenRouter price, leaving out unknown models', async () => {
    const row = { calls: 1, prompt_tokens: 1_000_000, completion_tokens: 0 };
    fanOutQuery.mockResolvedValue([
      { ...row, model: 'a/b', cost_usd: 1.6 },
      { model: 'a/b', calls: 3, prompt_tokens: 0, completion_tokens: 1_000_000, cost_usd: 6.8 }, // another region
      { ...row, model: 'a/unlisted', cost_usd: 1 },
      { ...row, model: 'a/unpriced', cost_usd: 1 },
    ]);
    readCatalogEntry.mockImplementation(async (_redis: unknown, model: string) => ({
      'a/b': { routers: [
        { name: 'provider-secondary', promptPricePerMtok: 99, completionPricePerMtok: 99 },
        { name: 'openrouter', promptPricePerMtok: 2, completionPricePerMtok: 10 },
      ] },
      'a/unpriced': { routers: [{ name: 'openrouter', promptPricePerMtok: 0, completionPricePerMtok: 0 }] },
    } as Record<string, unknown>)[model] ?? null);
    const app = await makeApp(makeControlDbMock(() => null));
    const r = await app.inject({ method: 'GET', url: '/admin/special-pricing/model-costs', headers: AUTH });
    expect(r.json().entries).toEqual([{ canonical_model_id: 'a/b', calls: 4, cost_vs_official: 8.4 / 12 }]);
  });

  describe('PATCH org', () => {
    const URL = '/admin/organizations/org-1/special-pricing';

    it.each([
      [{ special_pricing: true }, [true], 'special_pricing_toggled'],
      [{ special_pricing_group_id: G1 }, [G1], 'special_pricing_group_set'],
      [{ special_pricing_group_id: null }, [null], 'special_pricing_group_set'],
    ])('%j saves only that and audits', async (payload, values, eventType) => {
      let captured: unknown[] = [];
      let event: unknown[] = [];
      const db = makeControlDbMock((sql, params) => {
        if (sql.includes('UPDATE organizations')) {
          captured = params;
          return { rows: [{ id: 'org-1', special_pricing: true, special_pricing_group_id: null }] };
        }
        if (sql.includes('INSERT INTO billing_events')) event = params;
        return null;
      });
      const r = await (await makeApp(db)).inject({ method: 'PATCH', url: URL, headers: AUTH, payload });
      expect(r.statusCode).toBe(200);
      expect(captured).toEqual(['org-1', ...values]);
      expect(event.slice(0, 3)).toEqual(['admin-uid', 'org-1', eventType]);
    });

    it.each([
      [{}, 400], [{ special_pricing: null }, 400], [{ special_pricing_group_id: 'gold' }, 400],
      [{ special_pricing: true }, 404], // mock returns no org row
    ])('%j returns %i', async (payload, status) => {
      const app = await makeApp(makeControlDbMock(() => null));
      const r = await app.inject({ method: 'PATCH', url: URL, headers: AUTH, payload });
      expect(r.statusCode).toBe(status);
    });

    it('rejects a group that does not exist', async () => {
      const app = await makeApp(makeControlDbMock((sql) => (sql.includes('UPDATE organizations') ? fkError() : null)));
      const r = await app.inject({ method: 'PATCH', url: URL, headers: AUTH, payload: { special_pricing_group_id: G1 } });
      expect(r.statusCode).toBe(400);
      expect(r.json().error).toBe('group_not_found');
    });
  });
});
