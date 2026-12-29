import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';
import specialPricingRoutes from './special-pricing.js';

const fanOutQuery = vi.hoisted(() => vi.fn());
vi.mock('../../services/region-resolver.js', () => ({ fanOutQuery }));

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
      min_markup_pct: null,
    });
  });

  it.each([[0, 200], [null, 200], [-1, 400], [201, 400], [undefined, 400]])(
    'PATCH minimum markup %s returns %i', async (min_markup_pct, status) => {
      const db = makeControlDbMock((sql, p) =>
        sql.includes('INSERT INTO special_pricing_settings') ? { rows: [{ min_markup_pct: p[0] }] } : null);
      const r = await (await makeApp(db)).inject({
        method: 'PATCH', url: '/admin/special-pricing/settings', headers: AUTH, payload: { min_markup_pct },
      });
      expect(r.statusCode).toBe(status);
      if (status === 200) expect(r.json()).toEqual({ min_markup_pct });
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
      [G1, { default_discount_pct: 15 }, 200], [G1, { default_markup_pct: null }, 200],
      [G1, { default_discount_pct: 101 }, 400], [G1, { default_markup_pct: '5' }, 400], [G1, {}, 400],
      ['not-a-uuid', { default_markup_pct: 5 }, 404],
    ])('PATCH %s %j returns %i', async (id, payload, status) => {
      let sql = '';
      let params: unknown[] = [];
      const db = makeControlDbMock((q, p) => {
        if (!q.includes('UPDATE special_pricing_groups')) return null;
        sql = q; params = p;
        return { rows: [{ id }] };
      });
      const r = await (await makeApp(db)).inject({ method: 'PATCH', url: `${URL}/${id}`, headers: AUTH, payload });
      expect(r.statusCode).toBe(status);
      if (status === 200) {
        const [[name, value]] = Object.entries(payload);
        expect(params).toEqual([G1, 'admin-uid', value]);
        expect(sql).toMatch(new RegExp(`SET ${name} = \\$3, updated_by`)); // the other default is untouched
      }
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

    it.each([
      [{ markup_pct: 0 }, null, 0], [{ discount_pct: 25 }, 25, null],
    ])('PUT rate %j saves it for that group', async (rate, discount, markup) => {
      let saved: unknown[] = [];
      const db = makeControlDbMock((sql, params) => {
        if (!sql.includes('INSERT INTO special_pricing_group_rates')) return null;
        saved = params;
        return { rows: [{ canonical_model_id: params[1] }] };
      });
      const r = await (await makeApp(db)).inject({
        method: 'PUT', url: `${URL}/${G1}/rates`, headers: AUTH, payload: { canonical_model_id: 'a/b', ...rate },
      });
      expect(r.statusCode).toBe(200);
      expect(saved).toEqual([G1, 'a/b', discount, markup, 'admin-uid']);
    });

    it.each([
      [{ markup_pct: 10 }, 400], [{ canonical_model_id: 'a/b', markup_pct: 201 }, 400],
      [{ canonical_model_id: 'a/b', markup_pct: null }, 400],
      [{ canonical_model_id: 'a/b', discount_pct: 101 }, 400],
      [{ canonical_model_id: 'a/b', discount_pct: 10, markup_pct: 10 }, 400],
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

  describe('list prices', () => {
    const FLAT = {
      canonical_model_id: 'a/b', input: 1, cache_read: 0.1, cache_write_5m: 1.25, cache_write_1h: 2, output: 5,
      source_url: 'https://example.com/pricing',
    };
    const LONG = {
      long_prompt_threshold: 200000, long_input: 2, long_cache_read: 0.2, long_cache_write_5m: 2.5,
      long_cache_write_1h: 4, long_output: 7.5,
    };
    it.each([
      ['flat', FLAT, 204, undefined],
      ['tiered', { ...FLAT, ...LONG }, 204, undefined],
      ['no cached rate', { ...FLAT, cache_read: null }, 400, 'incomplete_list_price'],
      ['zero cached rate', { ...FLAT, cache_read: 0 }, 400, 'incomplete_list_price'],
      ['partial long rates', { ...FLAT, ...LONG, long_output: null }, 400, 'incomplete_list_price'],
      ['long rate without threshold', { ...FLAT, long_input: 2 }, 400, 'incomplete_list_price'],
      ['no source', { ...FLAT, source_url: '' }, 400, 'source_url_required'],
    ])('PUT %s', async (_name, payload, status, error) => {
      const db = makeControlDbMock(() => null);
      const app = await makeApp(db);
      const r = await app.inject({ method: 'PUT', url: '/admin/special-pricing/list-prices', headers: AUTH, payload });
      expect(r.statusCode).toBe(status);
      if (error) expect(r.json().error).toBe(error);
    });
  });

  it('observed discounts merge regions by summing before dividing', async () => {
    fanOutQuery.mockResolvedValue([
      { router: 'p1', model: 'a/b', calls: 1, cost_usd: 1, list_cost_usd: 1 },
      { router: 'p1', model: 'a/b', calls: 3, cost_usd: 5, list_cost_usd: 9 },
      { router: 'p2', model: 'a/b', calls: 1, cost_usd: 2, list_cost_usd: 2 },
    ]);
    const app = await makeApp(makeControlDbMock(() => null));
    const r = await app.inject({ method: 'GET', url: '/admin/special-pricing/observed-discounts', headers: AUTH });
    expect(r.json().entries).toEqual([
      { router: 'p1', model: 'a/b', calls: 4, cost_usd: 6, list_cost_usd: 10, discount_pct: 40 },
      { router: 'p2', model: 'a/b', calls: 1, cost_usd: 2, list_cost_usd: 2, discount_pct: 0 },
    ]);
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
