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

const GLOBAL = config.aiRouter.markupPct;

beforeEach(() => __clearSpecialPricingCache());

describe('resolveMarkupPct', () => {
  it('returns global for null org without querying', async () => {
    const pool = poolMock(() => ({ rows: [] }));
    const r = await resolveMarkupPct(pool, null, 'anthropic/claude-haiku-4.5');
    expect(r).toEqual({ pct: GLOBAL, source: 'global' });
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('returns global for a non-special org', async () => {
    const pool = poolMock((sql) =>
      sql.includes('FROM organizations') ? { rows: [{ special_pricing: false }] } : { rows: [] });
    const r = await resolveMarkupPct(pool, 'org-1', 'anthropic/claude-haiku-4.5');
    expect(r).toEqual({ pct: GLOBAL, source: 'global' });
  });

  it('returns the book pct for special org + model in book', async () => {
    const pool = poolMock((sql) => {
      if (sql.includes('FROM organizations')) return { rows: [{ special_pricing: true }] };
      if (sql.includes('FROM special_model_markups')) {
        return { rows: [{ canonical_model_id: 'anthropic/claude-haiku-4.5', markup_pct: '12.500' }] };
      }
      return { rows: [] };
    });
    const r = await resolveMarkupPct(pool, 'org-1', 'anthropic/claude-haiku-4.5');
    expect(r).toEqual({ pct: 12.5, source: 'special' });
  });

  it('returns global for special org + model NOT in book', async () => {
    const pool = poolMock((sql) => {
      if (sql.includes('FROM organizations')) return { rows: [{ special_pricing: true }] };
      if (sql.includes('FROM special_model_markups')) return { rows: [] };
      return { rows: [] };
    });
    const r = await resolveMarkupPct(pool, 'org-1', 'openai/gpt-5.5');
    expect(r).toEqual({ pct: GLOBAL, source: 'global' });
  });

  describe('rate order for a special org', () => {
    interface Rates { orgModel?: string; orgDefault?: string; bookModel?: string; sharedDefault?: string }
    function pricing(rates: Rates, special = true) {
      const modelRows = (pct?: string) =>
        ({ rows: pct === undefined ? [] : [{ canonical_model_id: 'm/a', markup_pct: pct }] });
      return poolMock((sql) => {
        if (sql.includes('FROM organizations')) {
          return { rows: [{ special_pricing: special, special_markup_pct: rates.orgDefault ?? null }] };
        }
        if (sql.includes('FROM organization_model_markups')) return modelRows(rates.orgModel);
        if (sql.includes('FROM special_model_markups')) return modelRows(rates.bookModel);
        return { rows: rates.sharedDefault === undefined ? [] : [{ default_markup_pct: rates.sharedDefault }] };
      });
    }
    const ALL: Rates = { orgModel: '5.000', orgDefault: '8.000', bookModel: '12.000', sharedDefault: '15.000' };

    it.each<[string, Rates, string, number]>([
      ["org's model rate wins", ALL, 'm/a', 5],
      ["org's default covers its unlisted models", ALL, 'm/b', 8],
      ["org's default beats the book", { ...ALL, orgModel: undefined }, 'm/a', 8],
      ['book applies when the org has no rate', { bookModel: '12.000', sharedDefault: '15.000' }, 'm/a', 12],
      ['shared default covers the rest', { bookModel: '12.000', sharedDefault: '15.000' }, 'm/b', 15],
      ["org's model rate of 0 is a rate", { ...ALL, orgModel: '0.000' }, 'm/a', 0],
      ["org's default of 0 is a rate", { ...ALL, orgDefault: '0.000' }, 'm/b', 0],
      ['shared default of 0 is a rate', { sharedDefault: '0.000' }, 'm/a', 0],
    ])('%s', async (_name, rates, model, expected) => {
      const r = await resolveMarkupPct(pricing(rates), 'org-1', model);
      expect(r).toEqual({ pct: expected, source: 'special' });
    });

    it('ignores saved rates while special pricing is off', async () => {
      const r = await resolveMarkupPct(pricing(ALL, false), 'org-1', 'm/a');
      expect(r).toEqual({ pct: GLOBAL, source: 'global' });
    });
  });

  it('degrades to global on DB error', async () => {
    const pool = poolMock(() => null);
    const r = await resolveMarkupPct(pool, 'org-1', 'anthropic/claude-haiku-4.5');
    expect(r).toEqual({ pct: GLOBAL, source: 'global_degraded' });
  });

  it('caches org pricing and book within TTL', async () => {
    const pool = poolMock((sql) => {
      if (sql.includes('FROM organizations')) return { rows: [{ special_pricing: true }] };
      if (sql.includes('FROM special_model_markups')) {
        return { rows: [{ canonical_model_id: 'm/a', markup_pct: '5' }] };
      }
      return { rows: [] };
    });
    await resolveMarkupPct(pool, 'org-1', 'm/a');
    await resolveMarkupPct(pool, 'org-1', 'm/a');
    await resolveMarkupPct(pool, 'org-1', 'm/b');
    expect(pool.query).toHaveBeenCalledTimes(4); // org + its model rates + book + shared default
  });

  it('clamps out-of-range book values into [0, 200]', async () => {
    const pool = poolMock((sql) => {
      if (sql.includes('FROM organizations')) return { rows: [{ special_pricing: true }] };
      if (sql.includes('FROM special_model_markups')) {
        return { rows: [{ canonical_model_id: 'm/a', markup_pct: '999' }] };
      }
      return { rows: [] };
    });
    const r = await resolveMarkupPct(pool, 'org-1', 'm/a');
    expect(r.pct).toBe(200);
  });
});
