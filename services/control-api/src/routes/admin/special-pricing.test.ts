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

  it('GET lists book entries', async () => {
    const db = makeControlDbMock((sql) =>
      sql.includes('FROM special_model_markups')
        ? { rows: [{ canonical_model_id: 'anthropic/claude-haiku-4.5', markup_pct: 12.5, updated_by: 'admin-uid', updated_at: '2026-08-12T00:00:00Z' }] }
        : null);
    const app = await makeApp(db);
    const r = await app.inject({ method: 'GET', url: '/admin/special-pricing', headers: AUTH });
    expect(r.statusCode).toBe(200);
    expect(r.json().entries[0].canonical_model_id).toBe('anthropic/claude-haiku-4.5');
  });

  it('PUT upserts and returns the entry', async () => {
    let captured: unknown[] = [];
    const db = makeControlDbMock((sql, params) => {
      if (sql.includes('INSERT INTO special_model_markups')) {
        captured = params;
        return { rows: [{ canonical_model_id: params[0], markup_pct: params[1], updated_by: params[2], updated_at: '2026-08-12T00:00:00Z' }] };
      }
      return null;
    });
    const app = await makeApp(db);
    const r = await app.inject({
      method: 'PUT', url: '/admin/special-pricing', headers: AUTH,
      payload: { canonical_model_id: 'openai/gpt-image-2', markup_pct: 15 },
    });
    expect(r.statusCode).toBe(200);
    expect(captured[0]).toBe('openai/gpt-image-2');
    expect(captured[1]).toBe(15);
    expect(captured[2]).toBe('admin-uid');
  });

  it('PUT rejects out-of-range pct', async () => {
    const app = await makeApp(makeControlDbMock(() => null));
    const r = await app.inject({
      method: 'PUT', url: '/admin/special-pricing', headers: AUTH,
      payload: { canonical_model_id: 'a/b', markup_pct: 201 },
    });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe('invalid_markup_pct');
  });

  it('PUT rejects missing model id', async () => {
    const app = await makeApp(makeControlDbMock(() => null));
    const r = await app.inject({
      method: 'PUT', url: '/admin/special-pricing', headers: AUTH,
      payload: { markup_pct: 10 },
    });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe('canonical_model_id_required');
  });

  it('DELETE removes by ?model= and 404s when absent', async () => {
    const db = makeControlDbMock((sql, params) =>
      sql.includes('DELETE FROM special_model_markups')
        ? { rows: [], rowCount: params[0] === 'a/b' ? 1 : 0 }
        : null);
    const app = await makeApp(db);
    const hit = await app.inject({ method: 'DELETE', url: `/admin/special-pricing?model=${encodeURIComponent('a/b')}`, headers: AUTH });
    expect(hit.statusCode).toBe(204);
    const miss = await app.inject({ method: 'DELETE', url: `/admin/special-pricing?model=${encodeURIComponent('x/y')}`, headers: AUTH });
    expect(miss.statusCode).toBe(404);
  });

  it('PATCH org toggle updates flag and audits', async () => {
    const sqls: string[] = [];
    const db = makeControlDbMock((sql, params) => {
      sqls.push(sql);
      if (sql.includes('UPDATE organizations')) {
        return { rows: [{ id: 'org-1', special_pricing: params[1], special_markup_pct: null }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO billing_events')) return { rows: [] };
      return null;
    });
    const app = await makeApp(db);
    const r = await app.inject({
      method: 'PATCH', url: '/admin/organizations/org-1/special-pricing', headers: AUTH,
      payload: { special_pricing: true },
    });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ id: 'org-1', special_pricing: true, special_markup_pct: null });
    expect(sqls.some(s => s.includes('INSERT INTO billing_events'))).toBe(true);
  });

  it.each([[12.5], [0], [null]])('PATCH sets only the org rate to %s', async (pct) => {
    let captured: unknown[] = [];
    let event: unknown[] = [];
    const db = makeControlDbMock((sql, params) => {
      if (sql.includes('UPDATE organizations')) {
        captured = params;
        return { rows: [{ id: 'org-1', special_pricing: true, special_markup_pct: pct }] };
      }
      if (sql.includes('INSERT INTO billing_events')) event = params;
      return null;
    });
    const app = await makeApp(db);
    const r = await app.inject({
      method: 'PATCH', url: '/admin/organizations/org-1/special-pricing', headers: AUTH,
      payload: { special_markup_pct: pct },
    });
    expect(r.statusCode).toBe(200);
    expect(captured).toEqual(['org-1', pct]);
    expect(event[2]).toBe('special_pricing_rate_set');
  });

  it.each([[{}], [{ special_pricing: null }], [{ special_markup_pct: 201 }], [{ special_markup_pct: '10' }], [{ special_discount_pct: 101 }]])(
    'PATCH rejects %j', async (payload) => {
      const app = await makeApp(makeControlDbMock(() => null));
      const r = await app.inject({
        method: 'PATCH', url: '/admin/organizations/org-1/special-pricing', headers: AUTH, payload,
      });
      expect(r.statusCode).toBe(400);
    });

  it.each([
    [{ default_discount_pct: 15 }, 200], [{ min_markup_pct: 0 }, 200], [{ default_markup_pct: null }, 200],
    [{ default_discount_pct: 101 }, 400], [{ min_markup_pct: -1 }, 400], [{}, 400],
  ])('PATCH settings %j returns %i', async (payload, status) => {
    let sql = '';
    let params: unknown[] = [];
    const db = makeControlDbMock((q, p) => {
      if (!q.includes('INSERT INTO special_pricing_settings')) return null;
      sql = q; params = p;
      return { rows: [payload] };
    });
    const app = await makeApp(db);
    const r = await app.inject({ method: 'PATCH', url: '/admin/special-pricing/settings', headers: AUTH, payload });
    expect(r.statusCode).toBe(status);
    if (status === 200) {
      const [[name, value]] = Object.entries(payload);
      expect(params).toEqual(['admin-uid', value]);
      expect(sql).toContain(`SET ${name} = EXCLUDED.${name}, updated_by`); // other settings untouched
    }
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

  describe('per-org model rates', () => {
    const URL = '/admin/organizations/org-1/special-pricing/models';

    it.each([
      [{ markup_pct: 0 }, null, 0], [{ discount_pct: 25 }, 25, null],
    ])('PUT %j saves the rate for that org and audits', async (rate, discount, markup) => {
      let saved: unknown[] = [];
      let event: unknown[] = [];
      const db = makeControlDbMock((sql, params) => {
        if (sql.includes('INSERT INTO organization_model_rates')) {
          saved = params;
          return { rows: [{ canonical_model_id: params[1], discount_pct: params[2], markup_pct: params[3] }] };
        }
        if (sql.includes('INSERT INTO billing_events')) event = params;
        return null;
      });
      const app = await makeApp(db);
      const r = await app.inject({
        method: 'PUT', url: URL, headers: AUTH, payload: { canonical_model_id: 'a/b', ...rate },
      });
      expect(r.statusCode).toBe(200);
      expect(saved).toEqual(['org-1', 'a/b', discount, markup, 'admin-uid']);
      expect(event[1]).toBe('org-1');
    });

    it.each([
      [{ markup_pct: 10 }, 400], [{ canonical_model_id: 'a/b', markup_pct: 201 }, 400],
      [{ canonical_model_id: 'a/b', markup_pct: null }, 400],
      [{ canonical_model_id: 'a/b', discount_pct: 101 }, 400],
      [{ canonical_model_id: 'a/b', discount_pct: 10, markup_pct: 10 }, 400],
      [{ canonical_model_id: 'a/b', markup_pct: 10 }, 404], // mock returns no org row
    ])('PUT %j returns %i', async (payload, status) => {
      const app = await makeApp(makeControlDbMock(() => null));
      const r = await app.inject({ method: 'PUT', url: URL, headers: AUTH, payload });
      expect(r.statusCode).toBe(status);
    });

    it('DELETE is scoped to the org', async () => {
      const db = makeControlDbMock((sql, params) =>
        sql.includes('DELETE FROM organization_model_rates')
          ? { rows: [], rowCount: params[0] === 'org-1' && params[1] === 'a/b' ? 1 : 0 } : null);
      const app = await makeApp(db);
      const hit = await app.inject({ method: 'DELETE', url: `${URL}?model=a%2Fb`, headers: AUTH });
      expect(hit.statusCode).toBe(204);
      const miss = await app.inject({ method: 'DELETE', url: `${URL.replace('org-1', 'org-2')}?model=a%2Fb`, headers: AUTH });
      expect(miss.statusCode).toBe(404);
    });
  });

  it('PATCH 404s for unknown org', async () => {
    const db = makeControlDbMock((sql) =>
      sql.includes('UPDATE organizations') ? { rows: [], rowCount: 0 } : null);
    const app = await makeApp(db);
    const r = await app.inject({
      method: 'PATCH', url: '/admin/organizations/nope/special-pricing', headers: AUTH,
      payload: { special_pricing: true },
    });
    expect(r.statusCode).toBe(404);
  });
});
