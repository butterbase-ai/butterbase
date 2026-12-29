import { describe, it, expect, vi, beforeEach } from 'vitest';
import { resolveMarkupPct, resolvePricing, __clearSpecialPricingCache } from './special-pricing.js';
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

interface Rate { discount_pct?: string; markup_pct?: string }
interface GroupSetup { discount?: string; markup?: string; models?: Record<string, Rate> }
const LIST = { canonical_model_id: 'm/a', input: '2', cache_read: '0.2', cache_write_5m: '2.5', cache_write_1h: '4', output: '10', long_prompt_threshold: null };

/** An org in group 'own' (or in none), with a default group, and a list price for m/a only. */
function pricingPool(s: {
  special?: boolean; own?: GroupSetup; shared?: GroupSetup; list?: object[] | null;
}) {
  const groups = Object.entries({ own: s.own, default: s.shared ?? {} }).filter(([, g]) => g) as Array<[string, GroupSetup]>;
  return poolMock((sql) => {
    if (sql.includes('FROM organizations')) {
      return { rows: [{ special_pricing: s.special ?? true, special_pricing_group_id: s.own ? 'own' : null }] };
    }
    if (sql.includes('FROM special_pricing_groups')) {
      return { rows: groups.map(([id, g]) => ({
        id, is_default: id === 'default', default_discount_pct: g.discount ?? null, default_markup_pct: g.markup ?? null,
      })) };
    }
    if (sql.includes('FROM special_pricing_group_rates')) {
      return { rows: groups.flatMap(([group_id, g]) =>
        Object.entries(g.models ?? {}).map(([canonical_model_id, rate]) => ({ group_id, canonical_model_id, ...rate }))) };
    }
    if (sql.includes('FROM model_list_prices')) return s.list === null ? null : { rows: s.list ?? [LIST] };
    return null;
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

  const own: GroupSetup = { markup: '8.000', models: { 'm/a': { markup_pct: '5.000' } } };
  const shared: GroupSetup = { markup: '15.000', models: { 'm/a': { markup_pct: '12.000' } } };

  it.each<[string, Parameters<typeof pricingPool>[0], string, number]>([
    ["the group's model rate wins", { own, shared }, 'm/a', 5],
    ["the group's default covers its unlisted models", { own, shared }, 'm/b', 8],
    ["the group's default beats the default group's model rate", { own: { markup: '8' }, shared }, 'm/a', 8],
    ["an empty group uses the default group's model rate", { own: {}, shared }, 'm/a', 12],
    ["an empty group uses the default group's default", { own: {}, shared }, 'm/b', 15],
    ["no group: the default group's model rate", { shared }, 'm/a', 12],
    ["no group: the default group's default", { shared }, 'm/b', 15],
    ['a model rate of 0 is a rate', { own: { ...own, models: { 'm/a': { markup_pct: '0' } } }, shared }, 'm/a', 0],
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
    expect(pool.query).toHaveBeenCalledTimes(4); // org + groups + rates + list prices
    await resolveMarkupPct(pool, 'org-2', 'm/a');
    expect(pool.query).toHaveBeenCalledTimes(5);
  });
});

describe('resolvePricing: discount off list', () => {
  const rate = (r: Rate) => ({ 'm/a': r });
  it.each<[string, Parameters<typeof pricingPool>[0], string, number | null]>([
    ["the group's model discount wins", { own: { discount: '20', models: rate({ discount_pct: '30' }) }, shared: { discount: '10' } }, 'm/a', 30],
    ["then the group's default", { own: { discount: '20' }, shared: { models: rate({ discount_pct: '10' }) } }, 'm/a', 20],
    ["an empty group uses the default group's model discount", { own: {}, shared: { discount: '5', models: rate({ discount_pct: '10' }) } }, 'm/a', 10],
    ["no group: the default group's default", { shared: { discount: '5' } }, 'm/a', 5],
    ['a discount of 0 is a rate', { own: { discount: '20', models: rate({ discount_pct: '0' }) } }, 'm/a', 0],
    ['a model markup turns the discount off', { own: { discount: '20', models: rate({ markup_pct: '5' }) } }, 'm/a', null],
    ["a model markup in the default group turns its default discount off", { shared: { discount: '5', models: rate({ markup_pct: '5' }) } }, 'm/a', null],
    ["a group with only a default markup does not pick up the default group's discount", { own: { markup: '8' }, shared: { discount: '5' } }, 'm/a', null],
    ['off when no discount is set', {}, 'm/a', null],
    ['off when special pricing is off', { special: false, own: { discount: '20' } }, 'm/a', null],
  ])('%s', async (_name, setup, model, expected) => {
    const r = await resolvePricing(pricingPool(setup), 'org-1', model);
    expect(r.discountPct).toBe(expected);
  });

  // The markup is the least a discounted call can cost.
  it.each<[string, Parameters<typeof pricingPool>[0], number]>([
    ["the model's own markup", { own: { markup: '8', models: rate({ discount_pct: '30', markup_pct: '5' }) }, shared: { markup: '15' } }, 5],
    ["the group's default markup", { own: { markup: '8', models: rate({ discount_pct: '30' }) }, shared: { markup: '15' } }, 8],
    ["the default group's model markup", { own: { models: rate({ discount_pct: '30' }) }, shared: { markup: '15', models: rate({ markup_pct: '12' }) } }, 12],
    ["the default group's default markup", { own: { models: rate({ discount_pct: '30' }) }, shared: { markup: '15' } }, 15],
    ['the global markup', { own: { models: rate({ discount_pct: '30' }) } }, GLOBAL],
  ])('a discounted model keeps %s', async (_name, setup, markupPct) => {
    expect(await resolvePricing(pricingPool(setup), 'org-1', 'm/a')).toMatchObject({ discountPct: 30, markupPct });
  });

  it.each([
    ['there is none', []],
    ['a rate is missing', [{ ...LIST, cache_read: null }]],
    ['long-prompt rates are missing', [{ ...LIST, long_prompt_threshold: 200000 }]],
  ])('has no list price when %s', async (_name, list) => {
    expect((await resolvePricing(pricingPool({ list }), 'org-1', 'm/a')).listPrice).toBeNull();
  });

  it('still returns the list price, for recording, when special pricing is off', async () => {
    const r = await resolvePricing(pricingPool({ special: false }), 'org-1', 'm/a');
    expect(r).toMatchObject({ markupSource: 'global', listPrice: { rates: { input: 2, cacheWrite1h: 4 } } });
  });

  it('a failed list lookup does not affect an org without special pricing', async () => {
    const r = await resolvePricing(pricingPool({ special: false, list: null }), 'org-1', 'm/a');
    expect(r).toMatchObject({ markupPct: GLOBAL, markupSource: 'global', listPrice: null });
  });
});
