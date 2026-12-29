import { describe, it, expect, vi, beforeEach } from 'vitest';
import { resolveMarkupPct, __clearSpecialPricingCache } from './special-pricing.js';
import { config } from '../../config.js';

function poolMock(handlers: (sql: string, params?: unknown[]) => { rows: any[] } | null) {
  return {
    query: vi.fn().mockImplementation(async (sql: string, params?: unknown[]) => {
      const r = handlers(sql, params);
      if (r === null) throw new Error('boom');
      return r;
    }),
  } as any;
}

interface GroupSetup { markup?: string; models?: Record<string, string> }

/** An org in group 'own' (or in none), alongside a default group. */
function pricingPool(s: { special?: boolean; own?: GroupSetup; shared?: GroupSetup }) {
  const groups = Object.entries({ own: s.own, default: s.shared ?? {} }).filter(([, g]) => g) as Array<[string, GroupSetup]>;
  return poolMock((sql) => {
    if (sql.includes('FROM organizations')) {
      return { rows: [{ special_pricing: s.special ?? true, special_pricing_group_id: s.own ? 'own' : null }] };
    }
    if (sql.includes('FROM special_pricing_groups')) {
      return { rows: groups.map(([id, g]) => ({ id, is_default: id === 'default', default_markup_pct: g.markup ?? null })) };
    }
    return { rows: groups.flatMap(([group_id, g]) =>
      Object.entries(g.models ?? {}).map(([canonical_model_id, markup_pct]) => ({ group_id, canonical_model_id, markup_pct }))) };
  });
}

const GLOBAL = config.aiRouter.markupPct;

beforeEach(() => __clearSpecialPricingCache());

describe('resolveMarkupPct', () => {
  it('returns global for null org without querying', async () => {
    const pool = poolMock(() => ({ rows: [] }));
    expect(await resolveMarkupPct(pool, null, 'm/a')).toEqual({ pct: GLOBAL, source: 'global' });
    expect(pool.query).not.toHaveBeenCalled();
  });

  const own: GroupSetup = { markup: '8.000', models: { 'm/a': '5.000' } };
  const shared: GroupSetup = { markup: '15.000', models: { 'm/a': '12.000' } };

  it.each<[string, Parameters<typeof pricingPool>[0], string, number]>([
    ["the group's model rate wins", { own, shared }, 'm/a', 5],
    ["the group's default covers its unlisted models", { own, shared }, 'm/b', 8],
    ["the group's default beats the default group's model rate", { own: { markup: '8' }, shared }, 'm/a', 8],
    ["an empty group uses the default group's model rate", { own: {}, shared }, 'm/a', 12],
    ["an empty group uses the default group's default", { own: {}, shared }, 'm/b', 15],
    ["no group: the default group's model rate", { shared }, 'm/a', 12],
    ["no group: the default group's default", { shared }, 'm/b', 15],
    ['a model rate of 0 is a rate', { own: { ...own, models: { 'm/a': '0' } }, shared }, 'm/a', 0],
    ['a default of 0 is a rate', { own: { markup: '0' }, shared }, 'm/b', 0],
    ['clamps to 200', { own: { markup: '999' } }, 'm/b', 200],
  ])('%s', async (_name, setup, model, expected) => {
    expect(await resolveMarkupPct(pricingPool(setup), 'org-1', model)).toEqual({ pct: expected, source: 'special' });
  });

  it.each([
    ['special pricing is off', { special: false, own, shared }],
    ['no group has a rate', { own: {} }],
  ])('returns global when %s', async (_name, setup) => {
    expect(await resolveMarkupPct(pricingPool(setup), 'org-1', 'm/a')).toEqual({ pct: GLOBAL, source: 'global' });
  });

  it('degrades to global on DB error', async () => {
    expect(await resolveMarkupPct(poolMock(() => null), 'org-1', 'm/a')).toEqual({ pct: GLOBAL, source: 'global_degraded' });
  });

  it('caches within TTL, sharing the groups between orgs', async () => {
    const pool = pricingPool({ own, shared });
    await resolveMarkupPct(pool, 'org-1', 'm/a');
    await resolveMarkupPct(pool, 'org-1', 'm/b');
    expect(pool.query).toHaveBeenCalledTimes(3); // org + groups + rates
    await resolveMarkupPct(pool, 'org-2', 'm/a');
    expect(pool.query).toHaveBeenCalledTimes(4);
  });
});
