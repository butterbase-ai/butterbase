import type pg from 'pg';
import { config } from '../../config.js';
import type { ListPrice, PricingContext, TokenRates } from './list-pricing.js';

export type MarkupSource = 'special' | 'global' | 'global_degraded';

const TTL_MS = 60_000;

/** A discount off list, or a markup on cost. For one model exactly one is set; a group's defaults may set both. */
interface Rate {
  discountPct: number | null;
  markupPct: number | null;
}

interface Group {
  defaults: Rate;
  models: Map<string, Rate>;
}

interface SharedPricing {
  groups: Map<string, Group>;
  defaultGroup: Group | null;
  /** Least we earn over cost on a list-priced call. List pricing is off until this is set. */
  minMarkupPct: number | null;
  listPrices: Map<string, ListPrice>;
}

interface OrgPricing {
  special: boolean;
  /** Null means the default group. */
  groupId: string | null;
}

let sharedCache: { at: number; shared: SharedPricing } | null = null;
const orgCache = new Map<string, { at: number; pricing: OrgPricing }>();

/** pg returns numeric as a string; NULL and garbage both mean "not set". */
function parseNum(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  const n = parseFloat(String(raw));
  return Number.isFinite(n) ? n : null;
}

/** Test hook: reset module-level caches between cases. */
export function __clearSpecialPricingCache(): void {
  sharedCache = null;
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
  if (sharedCache && now - sharedCache.at < TTL_MS) return sharedCache.shared;
  const [groupRes, rateRes, settingsRes, listRes] = await Promise.all([
    controlDb.query('SELECT id, is_default, default_discount_pct, default_markup_pct FROM special_pricing_groups'),
    controlDb.query('SELECT group_id, canonical_model_id, discount_pct, markup_pct FROM special_pricing_group_rates'),
    controlDb.query('SELECT min_markup_pct FROM special_pricing_settings'),
    controlDb.query('SELECT * FROM model_list_prices'),
  ]);
  const groups = new Map<string, Group>();
  let defaultGroup: Group | null = null;
  for (const row of groupRes.rows) {
    const group: Group = {
      defaults: { discountPct: parseNum(row.default_discount_pct), markupPct: parseNum(row.default_markup_pct) },
      models: new Map(),
    };
    groups.set(row.id, group);
    if (row.is_default) defaultGroup = group;
  }
  for (const row of rateRes.rows) {
    groups.get(row.group_id)?.models.set(row.canonical_model_id, {
      discountPct: parseNum(row.discount_pct), markupPct: parseNum(row.markup_pct),
    });
  }
  const listPrices = new Map<string, ListPrice>();
  for (const row of listRes.rows) {
    const price = toListPrice(row);
    if (price) listPrices.set(row.canonical_model_id, price);
  }
  const shared = { groups, defaultGroup, listPrices, minMarkupPct: parseNum(settingsRes.rows[0]?.min_markup_pct) };
  sharedCache = { at: now, shared };
  return shared;
}

async function loadOrgPricing(controlDb: pg.Pool, orgId: string): Promise<OrgPricing> {
  const now = Date.now();
  const hit = orgCache.get(orgId);
  if (hit && now - hit.at < TTL_MS) return hit.pricing;
  const res = await controlDb.query(
    'SELECT special_pricing, special_pricing_group_id FROM organizations WHERE id = $1',
    [orgId],
  );
  const org = res.rows[0];
  const pricing = { special: org?.special_pricing === true, groupId: org?.special_pricing_group_id ?? null };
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
 * The rates that apply to a model. Groups are tried in order: the org's own, then
 * the default group. Within a group its rate for the model beats its defaults.
 *
 * The first group that says anything about the model decides whether the org gets a
 * discount. So a markup there means no discount, even if the default group has one.
 * The markup is looked up on its own, because a discounted model still needs one when
 * it has no list price.
 */
function ratesFor(groups: Group[], model: string): Rate {
  let markupPct: number | null = null;
  let deciding: Rate | null = null;
  for (const { defaults, models } of groups) {
    const own = models.get(model);
    markupPct ??= own?.markupPct ?? defaults.markupPct;
    const hasDefault = defaults.discountPct !== null || defaults.markupPct !== null;
    deciding ??= own ?? (hasDefault ? defaults : null);
  }
  return { discountPct: deciding?.discountPct ?? null, markupPct };
}

/**
 * How to price one call. Never throws: a control-DB failure degrades to the
 * global markup so the request proceeds (source 'global_degraded', logged for ops).
 *
 * Orgs without special_pricing pay the global AI_MARKUP_PERCENT.
 *
 * A special_pricing org pays its group's rates (see ratesFor): a discount off list
 * when one applies, the model has a list price and the minimum markup is set.
 * Otherwise cost plus the group markup, or the global markup if there is none.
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
    const own = org.groupId === null ? null : shared.groups.get(org.groupId);
    const { discountPct: discount, markupPct: markup } = ratesFor(
      [own, shared.defaultGroup].filter((g): g is Group => g != null), model,
    );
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
