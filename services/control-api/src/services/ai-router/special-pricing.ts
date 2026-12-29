import type pg from 'pg';
import { config } from '../../config.js';

export type MarkupSource = 'special' | 'global' | 'global_degraded';

const TTL_MS = 60_000;

interface Group {
  defaultPct: number | null;
  models: Map<string, number>;
}

interface Groups {
  byId: Map<string, Group>;
  default: Group | null;
}

interface OrgPricing {
  special: boolean;
  /** Null means the default group. */
  groupId: string | null;
}

let groupsCache: { at: number; groups: Groups } | null = null;
const orgCache = new Map<string, { at: number; pricing: OrgPricing }>();

/** Test hook: reset module-level caches between cases. */
export function __clearSpecialPricingCache(): void {
  groupsCache = null;
  orgCache.clear();
}

/** pg returns numeric as a string; NULL and garbage both mean "not set". */
function parsePct(raw: unknown): number | null {
  const pct = parseFloat(String(raw));
  return Number.isFinite(pct) ? pct : null;
}

async function loadGroups(controlDb: pg.Pool): Promise<Groups> {
  const now = Date.now();
  if (groupsCache && now - groupsCache.at < TTL_MS) return groupsCache.groups;
  const [groupRes, rateRes] = await Promise.all([
    controlDb.query('SELECT id, is_default, default_markup_pct FROM special_pricing_groups'),
    controlDb.query('SELECT group_id, canonical_model_id, markup_pct FROM special_pricing_group_rates'),
  ]);
  const groups: Groups = { byId: new Map(), default: null };
  for (const row of groupRes.rows) {
    const group: Group = { defaultPct: parsePct(row.default_markup_pct), models: new Map() };
    groups.byId.set(row.id, group);
    if (row.is_default) groups.default = group;
  }
  for (const row of rateRes.rows) {
    const pct = parsePct(row.markup_pct);
    if (pct !== null) groups.byId.get(row.group_id)?.models.set(row.canonical_model_id, pct);
  }
  groupsCache = { at: now, groups };
  return groups;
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

/**
 * Effective markup for one request. An org without special_pricing pays the global
 * AI_MARKUP_PERCENT. A special_pricing org pays the first of these that is set:
 *   its group's rate for the model, its group's default,
 *   the default group's rate for the model, the default group's default, global.
 *
 * Never throws: a control-DB failure degrades to the global markup so the request
 * proceeds (source 'global_degraded', logged for ops).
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
    const groups = await loadGroups(controlDb);
    const own = org.groupId === null ? undefined : groups.byId.get(org.groupId);
    const pct = own?.models.get(model) ?? own?.defaultPct
      ?? groups.default?.models.get(model) ?? groups.default?.defaultPct;
    if (pct == null) return { pct: globalPct, source: 'global' };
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
