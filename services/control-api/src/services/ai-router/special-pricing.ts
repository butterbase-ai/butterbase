import type pg from 'pg';
import { config } from '../../config.js';

export type MarkupSource = 'special' | 'global' | 'global_degraded';

const TTL_MS = 60_000;

interface PricingBook {
  models: Map<string, number>;
  /** Shared rate when nothing more specific is set. */
  defaultPct: number | null;
}

interface OrgPricing {
  special: boolean;
  /** This org's own rate per model. */
  models: Map<string, number>;
  /** This org's own rate for models without one. */
  defaultPct: number | null;
}

let bookCache: { at: number; book: PricingBook } | null = null;
const orgCache = new Map<string, { at: number; pricing: OrgPricing }>();

/** pg returns numeric as a string; NULL and garbage both mean "not set". */
function parsePct(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  const pct = parseFloat(String(raw));
  return Number.isFinite(pct) ? pct : null;
}

/** Test hook: reset module-level caches between cases. */
export function __clearSpecialPricingCache(): void {
  bookCache = null;
  orgCache.clear();
}

function toRateMap(rows: Array<{ canonical_model_id: string; markup_pct: string }>): Map<string, number> {
  const rates = new Map<string, number>();
  for (const row of rows) {
    const pct = parsePct(row.markup_pct);
    if (pct !== null) rates.set(row.canonical_model_id, pct);
  }
  return rates;
}

async function loadBook(controlDb: pg.Pool): Promise<PricingBook> {
  const now = Date.now();
  if (bookCache && now - bookCache.at < TTL_MS) return bookCache.book;
  const [modelRes, settingsRes] = await Promise.all([
    controlDb.query('SELECT canonical_model_id, markup_pct FROM special_model_markups'),
    controlDb.query('SELECT default_markup_pct FROM special_pricing_settings'),
  ]);
  const book = { models: toRateMap(modelRes.rows), defaultPct: parsePct(settingsRes.rows[0]?.default_markup_pct) };
  bookCache = { at: now, book };
  return book;
}

async function loadOrgPricing(controlDb: pg.Pool, orgId: string): Promise<OrgPricing> {
  const now = Date.now();
  const hit = orgCache.get(orgId);
  if (hit && now - hit.at < TTL_MS) return hit.pricing;
  const res = await controlDb.query(
    'SELECT special_pricing, special_markup_pct FROM organizations WHERE id = $1',
    [orgId],
  );
  const special = res.rows[0]?.special_pricing === true;
  // Most orgs are not special; don't spend a query on rates they can't use.
  const modelRes = special
    ? await controlDb.query(
        'SELECT canonical_model_id, markup_pct FROM organization_model_markups WHERE organization_id = $1',
        [orgId],
      )
    : { rows: [] };
  const pricing = {
    special,
    models: toRateMap(modelRes.rows),
    defaultPct: parsePct(res.rows[0]?.special_markup_pct),
  };
  orgCache.set(orgId, { at: now, pricing });
  return pricing;
}

/**
 * Effective markup for one request. An org flagged special_pricing gets the
 * first of these that is set: its own rate for the canonical model, its own
 * default, the shared book's rate for the model, the shared default. Everyone else, and special orgs
 * with none of those, get the global AI_MARKUP_PERCENT. Never throws — a control-DB failure
 * degrades to the global markup so the request proceeds (source
 * 'global_degraded', logged for ops).
 */
export async function resolveMarkupPct(
  controlDb: pg.Pool,
  organizationId: string | null,
  model: string,
): Promise<{ pct: number; source: MarkupSource }> {
  const globalPct = config.aiRouter.markupPct;
  if (!organizationId) return { pct: globalPct, source: 'global' };
  try {
    const org = await loadOrgPricing(controlDb, organizationId);
    if (!org.special) return { pct: globalPct, source: 'global' };
    let pct = org.models.get(model) ?? org.defaultPct;
    if (pct === null) {
      const book = await loadBook(controlDb);
      pct = book.models.get(model) ?? book.defaultPct;
    }
    if (pct === null) return { pct: globalPct, source: 'global' };
    return { pct: Math.max(0, Math.min(200, pct)), source: 'special' };
  } catch (err) {
    console.warn(JSON.stringify({
      level: 'warn',
      type: 'ai_router.special_pricing_degraded',
      organization_id: organizationId,
      canonical_model: model,
      error: String(err),
    }));
    return { pct: globalPct, source: 'global_degraded' };
  }
}
