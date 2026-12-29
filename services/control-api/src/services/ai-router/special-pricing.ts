import type pg from 'pg';
import { config } from '../../config.js';
import type { ListPrice, PricingContext, TokenRates } from './list-pricing.js';

export type MarkupSource = 'special' | 'global' | 'global_degraded';

const TTL_MS = 60_000;

interface SharedPricing {
  /** Shared per-model markups. */
  models: Map<string, number>;
  defaultMarkupPct: number | null;
  defaultDiscountPct: number | null;
  /** Least we earn over cost on a list-priced call. List pricing is off until this is set. */
  minMarkupPct: number | null;
  listPrices: Map<string, ListPrice>;
}

/** One org's exception for one model: a discount off list, or a markup on cost. */
interface ModelRate {
  discountPct: number | null;
  markupPct: number | null;
}

interface OrgPricing {
  special: boolean;
  models: Map<string, ModelRate>;
  defaultMarkupPct: number | null;
  defaultDiscountPct: number | null;
}

let bookCache: { at: number; book: SharedPricing } | null = null;
const orgCache = new Map<string, { at: number; pricing: OrgPricing }>();

/** pg returns numeric as a string; NULL and garbage both mean "not set". */
function parseNum(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  const n = parseFloat(String(raw));
  return Number.isFinite(n) ? n : null;
}

/** Test hook: reset module-level caches between cases. */
export function __clearSpecialPricingCache(): void {
  bookCache = null;
  orgCache.clear();
}

function toListPrice(row: Record<string, unknown>): ListPrice | null {
  const rates = (prefix: string): TokenRates | null => {
    const r = {
      input: parseNum(row[`${prefix}input`]),
      cacheRead: parseNum(row[`${prefix}cache_read`]),
      cacheWrite5m: parseNum(row[`${prefix}cache_write_5m`]),
      cacheWrite1h: parseNum(row[`${prefix}cache_write_1h`]),
      output: parseNum(row[`${prefix}output`]),
    };
    return Object.values(r).some((v) => v === null) ? null : (r as TokenRates);
  };
  const base = rates('');
  if (!base) return null;
  const threshold = parseNum(row.long_prompt_threshold);
  if (threshold === null) return { rates: base, longPrompt: null };
  const long = rates('long_');
  return long && { rates: base, longPrompt: { threshold, rates: long } };
}

async function loadShared(controlDb: pg.Pool): Promise<SharedPricing> {
  const now = Date.now();
  if (bookCache && now - bookCache.at < TTL_MS) return bookCache.book;
  const [modelRes, settingsRes, listRes] = await Promise.all([
    controlDb.query('SELECT canonical_model_id, markup_pct FROM special_model_markups'),
    controlDb.query(
      'SELECT default_markup_pct, default_discount_pct, min_markup_pct FROM special_pricing_settings',
    ),
    controlDb.query('SELECT * FROM model_list_prices'),
  ]);
  const models = new Map<string, number>();
  for (const row of modelRes.rows) {
    const pct = parseNum(row.markup_pct);
    if (pct !== null) models.set(row.canonical_model_id, pct);
  }
  const listPrices = new Map<string, ListPrice>();
  for (const row of listRes.rows) {
    const price = toListPrice(row);
    if (price) listPrices.set(row.canonical_model_id, price);
  }
  const settings = settingsRes.rows[0];
  const book = {
    models,
    listPrices,
    defaultMarkupPct: parseNum(settings?.default_markup_pct),
    defaultDiscountPct: parseNum(settings?.default_discount_pct),
    minMarkupPct: parseNum(settings?.min_markup_pct),
  };
  bookCache = { at: now, book };
  return book;
}

async function loadOrgPricing(controlDb: pg.Pool, orgId: string): Promise<OrgPricing> {
  const now = Date.now();
  const hit = orgCache.get(orgId);
  if (hit && now - hit.at < TTL_MS) return hit.pricing;
  const res = await controlDb.query(
    'SELECT special_pricing, special_markup_pct, special_discount_pct FROM organizations WHERE id = $1',
    [orgId],
  );
  const org = res.rows[0];
  const special = org?.special_pricing === true;
  // Most orgs are not special; don't spend a query on rates they can't use.
  const modelRes = special
    ? await controlDb.query(
        'SELECT canonical_model_id, discount_pct, markup_pct FROM organization_model_rates WHERE organization_id = $1',
        [orgId],
      )
    : { rows: [] };
  const pricing = {
    special,
    models: new Map(modelRes.rows.map((row): [string, ModelRate] => [
      row.canonical_model_id,
      { discountPct: parseNum(row.discount_pct), markupPct: parseNum(row.markup_pct) },
    ])),
    defaultMarkupPct: parseNum(org?.special_markup_pct),
    defaultDiscountPct: parseNum(org?.special_discount_pct),
  };
  orgCache.set(orgId, { at: now, pricing });
  return pricing;
}

/** The model's list price, or null. Never throws: it is only recorded for most calls. */
async function lookupListPrice(controlDb: pg.Pool, model: string): Promise<ListPrice | null> {
  try {
    return (await loadShared(controlDb)).listPrices.get(model) ?? null;
  } catch {
    return null;
  }
}

/**
 * How to price one call. Never throws: a control-DB failure degrades to the
 * global markup so the request proceeds (source 'global_degraded', logged for ops).
 *
 * Orgs without special_pricing pay the global AI_MARKUP_PERCENT.
 *
 * A special_pricing org pays a discount off list when the model has a list price,
 * the minimum markup is set, and a discount applies. The discount is the first set of:
 *   its rate for the model, its default, the shared default.
 * Otherwise it pays cost plus the first markup set of:
 *   its rate for the model, its default, the shared book, the shared default, global.
 * An org's rate for a model is one or the other, so a markup there turns the
 * discount off for that model.
 */
export async function resolvePricing(
  controlDb: pg.Pool,
  organizationId: string | null,
  model: string,
): Promise<PricingContext> {
  const globalPct = config.aiRouter.markupPct;
  const global: PricingContext = { markupPct: globalPct, markupSource: 'global', listPrice: null, listTerms: null };
  if (!organizationId) return global;
  try {
    const org = await loadOrgPricing(controlDb, organizationId);
    if (!org.special) return { ...global, listPrice: await lookupListPrice(controlDb, model) };

    const shared = await loadShared(controlDb);
    const own = org.models.get(model);
    const markup = own?.markupPct ?? org.defaultMarkupPct ?? shared.models.get(model) ?? shared.defaultMarkupPct;
    const discount = own?.markupPct != null
      ? null
      : own?.discountPct ?? org.defaultDiscountPct ?? shared.defaultDiscountPct;
    const listPrice = shared.listPrices.get(model) ?? null;
    return {
      markupPct: markup === null ? globalPct : Math.max(0, Math.min(200, markup)),
      markupSource: markup === null ? 'global' : 'special',
      listPrice,
      listTerms: listPrice && discount !== null && shared.minMarkupPct !== null
        ? { discountPct: Math.max(0, Math.min(100, discount)), minMarkupPct: Math.max(0, shared.minMarkupPct) }
        : null,
    };
  } catch (err) {
    console.warn(JSON.stringify({
      level: 'warn',
      type: 'ai_router.special_pricing_degraded',
      organization_id: organizationId,
      canonical_model: model,
      error: String(err),
    }));
    return { ...global, markupSource: 'global_degraded' };
  }
}

/** The markup alone, for calls that have no token list price (images, video, embeddings, decisions). */
export async function resolveMarkupPct(
  controlDb: pg.Pool,
  organizationId: string | null,
  model: string,
): Promise<{ pct: number; source: MarkupSource }> {
  const { markupPct, markupSource } = await resolvePricing(controlDb, organizationId, model);
  return { pct: markupPct, source: markupSource };
}
