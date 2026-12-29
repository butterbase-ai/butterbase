// Admin CRUD for special pricing: groups and their rates, model makers' list prices,
// the minimum markup, and which group each org is in. How a rate is chosen is
// documented in services/ai-router/special-pricing.ts.
// Model ids are canonical Redis catalog ids (vendor/model). They contain '/', so they
// travel in the body or query string, never as a path param.
import type { FastifyPluginAsync } from 'fastify';
import { requireAdmin } from '../../lib/admin-guard.js';
import { fanOutQuery } from '../../services/region-resolver.js';

function isValidPct(v: unknown, max = 200): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max;
}

/** A group's default rates and their upper bounds. A field name is also its column name. */
const GROUP_PCTS = { default_discount_pct: 100, default_markup_pct: 200 } as const;

/** The known percentage fields present in `body`, or null if any is invalid. Null values clear. */
function readPcts(body: Record<string, unknown>, fields: Record<string, number>): Array<[string, number | null]> | null {
  const present = Object.entries(fields).filter(([name]) => body[name] !== undefined);
  if (present.some(([name, max]) => body[name] !== null && !isValidPct(body[name], max))) return null;
  return present.map(([name]) => [name, body[name] as number | null]);
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const GROUP_COLUMNS = `id, name, is_default, default_discount_pct::float8 AS default_discount_pct,
  default_markup_pct::float8 AS default_markup_pct`;

const BASE_RATES = ['input', 'cache_read', 'cache_write_5m', 'cache_write_1h', 'output'];
const LONG_FIELDS = ['long_prompt_threshold', ...BASE_RATES.map((r) => `long_${r}`)];
const isPositive = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v > 0;

const specialPricingRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/admin/special-pricing', { config: { public: true } }, async (req, reply) => {
    const user = await requireAdmin(req, reply, (fastify as any).controlDb, (fastify as any).authProvider);
    if (!user) return;
    const ctrl = (fastify as any).controlDb;
    const [groups, rates, orgs, settings] = await Promise.all([
      ctrl.query(`SELECT ${GROUP_COLUMNS} FROM special_pricing_groups ORDER BY is_default DESC, lower(name)`),
      ctrl.query(
        `SELECT group_id, canonical_model_id, discount_pct::float8 AS discount_pct,
                markup_pct::float8 AS markup_pct, updated_by, updated_at
           FROM special_pricing_group_rates ORDER BY canonical_model_id`,
      ),
      // Orgs with special pricing off are listed too when assigned: they keep the
      // group from being deleted.
      ctrl.query(
        `SELECT o.id, o.name, o.special_pricing, coalesce(o.special_pricing_group_id, d.id) AS group_id
           FROM organizations o LEFT JOIN special_pricing_groups d ON d.is_default
          WHERE o.special_pricing OR o.special_pricing_group_id IS NOT NULL
          ORDER BY lower(o.name)`,
      ),
      ctrl.query(`SELECT min_markup_pct::float8 AS min_markup_pct FROM special_pricing_settings`),
    ]);
    const inGroup = (rows: any[], groupId: string) =>
      rows.filter((row) => row.group_id === groupId).map(({ group_id: _groupId, ...row }) => row);
    return {
      groups: groups.rows.map((g: any) => ({
        ...g, rates: inGroup(rates.rows, g.id), organizations: inGroup(orgs.rows, g.id),
      })),
      min_markup_pct: settings.rows[0]?.min_markup_pct ?? null,
    };
  });

  // null clears the minimum, which turns discounts off.
  fastify.patch('/admin/special-pricing/settings', { config: { public: true } }, async (req, reply) => {
    const user = await requireAdmin(req, reply, (fastify as any).controlDb, (fastify as any).authProvider);
    if (!user) return;
    const ctrl = (fastify as any).controlDb;
    const { min_markup_pct } = (req.body ?? {}) as { min_markup_pct?: unknown };
    if (min_markup_pct !== null && !isValidPct(min_markup_pct)) {
      reply.code(400).send({ error: 'invalid_pct' });
      return;
    }
    const res = await ctrl.query(
      `INSERT INTO special_pricing_settings (id, min_markup_pct, updated_by) VALUES (true, $1, $2)
       ON CONFLICT (id) DO UPDATE
          SET min_markup_pct = EXCLUDED.min_markup_pct, updated_by = EXCLUDED.updated_by, updated_at = now()
       RETURNING min_markup_pct::float8 AS min_markup_pct`,
      [min_markup_pct, user.id],
    );
    return res.rows[0];
  });

  fastify.post('/admin/special-pricing/groups', { config: { public: true } }, async (req, reply) => {
    const user = await requireAdmin(req, reply, (fastify as any).controlDb, (fastify as any).authProvider);
    if (!user) return;
    const ctrl = (fastify as any).controlDb;
    const { name } = (req.body ?? {}) as { name?: unknown };
    if (typeof name !== 'string' || !name.trim()) {
      reply.code(400).send({ error: 'name_required' });
      return;
    }
    const res = await ctrl.query(
      `INSERT INTO special_pricing_groups (name, updated_by) VALUES ($1, $2)
       ON CONFLICT DO NOTHING RETURNING ${GROUP_COLUMNS}`,
      [name.trim(), user.id],
    );
    if (res.rows.length === 0) {
      reply.code(409).send({ error: 'group_name_taken' });
      return;
    }
    reply.code(201);
    return { group: res.rows[0] };
  });

  // Default rates. Omitted fields keep their value; null clears one.
  fastify.patch('/admin/special-pricing/groups/:groupId', { config: { public: true } }, async (req, reply) => {
    const user = await requireAdmin(req, reply, (fastify as any).controlDb, (fastify as any).authProvider);
    if (!user) return;
    const ctrl = (fastify as any).controlDb;
    const { groupId } = req.params as { groupId: string };
    const changes = readPcts((req.body ?? {}) as Record<string, unknown>, GROUP_PCTS);
    if (!changes || changes.length === 0) {
      reply.code(400).send({ error: 'invalid_pct' });
      return;
    }
    const res = UUID.test(groupId)
      ? await ctrl.query(
          `UPDATE special_pricing_groups
              SET ${changes.map(([col], i) => `${col} = $${i + 3}`).join(', ')}, updated_by = $2, updated_at = now()
            WHERE id = $1 RETURNING ${GROUP_COLUMNS}`,
          [groupId, user.id, ...changes.map(([, value]) => value)],
        )
      : { rows: [] };
    if (res.rows.length === 0) {
      reply.code(404).send({ error: 'group_not_found' });
      return;
    }
    return { group: res.rows[0] };
  });

  fastify.delete('/admin/special-pricing/groups/:groupId', { config: { public: true } }, async (req, reply) => {
    const user = await requireAdmin(req, reply, (fastify as any).controlDb, (fastify as any).authProvider);
    if (!user) return;
    const ctrl = (fastify as any).controlDb;
    const { groupId } = req.params as { groupId: string };
    try {
      const res = UUID.test(groupId)
        ? await ctrl.query(`DELETE FROM special_pricing_groups WHERE id = $1 AND NOT is_default`, [groupId])
        : { rowCount: 0 };
      if ((res.rowCount ?? 0) === 0) {
        reply.code(404).send({ error: 'group_not_found' });
        return;
      }
    } catch (err) {
      if ((err as { code?: string }).code !== '23503') throw err; // foreign key: orgs are still in it
      reply.code(409).send({ error: 'group_in_use' });
      return;
    }
    reply.code(204).send();
  });

  // A group's rate for one model: a discount off list or a markup on cost.
  fastify.put('/admin/special-pricing/groups/:groupId/rates', { config: { public: true } }, async (req, reply) => {
    const user = await requireAdmin(req, reply, (fastify as any).controlDb, (fastify as any).authProvider);
    if (!user) return;
    const ctrl = (fastify as any).controlDb;
    const { groupId } = req.params as { groupId: string };
    const { canonical_model_id, discount_pct, markup_pct } = (req.body ?? {}) as {
      canonical_model_id?: string; discount_pct?: number; markup_pct?: number;
    };
    if (!canonical_model_id || typeof canonical_model_id !== 'string') {
      reply.code(400).send({ error: 'canonical_model_id_required' });
      return;
    }
    const isDiscount = discount_pct != null;
    if (isDiscount === (markup_pct != null) || (isDiscount ? !isValidPct(discount_pct, 100) : !isValidPct(markup_pct))) {
      reply.code(400).send({ error: 'invalid_pct' });
      return;
    }
    // Selecting from the groups makes an unknown group a 404, not an FK error.
    const res = UUID.test(groupId)
      ? await ctrl.query(
          `INSERT INTO special_pricing_group_rates (group_id, canonical_model_id, discount_pct, markup_pct, updated_by)
           SELECT id, $2, $3::numeric, $4::numeric, $5::uuid FROM special_pricing_groups WHERE id = $1
           ON CONFLICT (group_id, canonical_model_id)
           DO UPDATE SET discount_pct = EXCLUDED.discount_pct, markup_pct = EXCLUDED.markup_pct,
                         updated_by = EXCLUDED.updated_by, updated_at = now()
           RETURNING canonical_model_id, discount_pct::float8 AS discount_pct,
                     markup_pct::float8 AS markup_pct, updated_by, updated_at`,
          [groupId, canonical_model_id, discount_pct ?? null, markup_pct ?? null, user.id],
        )
      : { rows: [] };
    if (res.rows.length === 0) {
      reply.code(404).send({ error: 'group_not_found' });
      return;
    }
    return { entry: res.rows[0] };
  });

  fastify.delete('/admin/special-pricing/groups/:groupId/rates', { config: { public: true } }, async (req, reply) => {
    const user = await requireAdmin(req, reply, (fastify as any).controlDb, (fastify as any).authProvider);
    if (!user) return;
    const ctrl = (fastify as any).controlDb;
    const { groupId } = req.params as { groupId: string };
    const { model } = req.query as { model?: string };
    if (!model) {
      reply.code(400).send({ error: 'model_required' });
      return;
    }
    const res = UUID.test(groupId)
      ? await ctrl.query(
          `DELETE FROM special_pricing_group_rates WHERE group_id = $1 AND canonical_model_id = $2`,
          [groupId, model],
        )
      : { rowCount: 0 };
    if ((res.rowCount ?? 0) === 0) {
      reply.code(404).send({ error: 'entry_not_found' });
      return;
    }
    reply.code(204).send();
  });

  fastify.get('/admin/special-pricing/list-prices', { config: { public: true } }, async (req, reply) => {
    const user = await requireAdmin(req, reply, (fastify as any).controlDb, (fastify as any).authProvider);
    if (!user) return;
    const ctrl = (fastify as any).controlDb;
    const res = await ctrl.query(
      `SELECT canonical_model_id, ${[...BASE_RATES, ...LONG_FIELDS].map((c) => `${c}::float8 AS ${c}`).join(', ')},
              source_url, verified_at::text AS verified_at
         FROM model_list_prices ORDER BY canonical_model_id`,
    );
    return { entries: res.rows };
  });

  // Saving states that the admin checked every rate against `source_url` today.
  fastify.put('/admin/special-pricing/list-prices', { config: { public: true } }, async (req, reply) => {
    const user = await requireAdmin(req, reply, (fastify as any).controlDb, (fastify as any).authProvider);
    if (!user) return;
    const ctrl = (fastify as any).controlDb;
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (!body.canonical_model_id || typeof body.canonical_model_id !== 'string') {
      reply.code(400).send({ error: 'canonical_model_id_required' });
      return;
    }
    const isLong = body.long_prompt_threshold != null;
    const complete = BASE_RATES.every((f) => isPositive(body[f]))
      && (isLong
        ? LONG_FIELDS.every((f) => isPositive(body[f])) && Number.isInteger(body.long_prompt_threshold)
        : LONG_FIELDS.every((f) => body[f] == null));
    if (!complete) {
      reply.code(400).send({ error: 'incomplete_list_price' });
      return;
    }
    if (typeof body.source_url !== 'string' || !/^https:\/\//.test(body.source_url)) {
      reply.code(400).send({ error: 'source_url_required' });
      return;
    }
    const cols = [...BASE_RATES, ...LONG_FIELDS, 'source_url'];
    await ctrl.query(
      `INSERT INTO model_list_prices (canonical_model_id, updated_by, verified_at, ${cols.join(', ')})
       VALUES ($1, $2, current_date, ${cols.map((_, i) => `$${i + 3}`).join(', ')})
       ON CONFLICT (canonical_model_id) DO UPDATE
          SET ${['updated_by', 'verified_at', ...cols].map((c) => `${c} = EXCLUDED.${c}`).join(', ')}`,
      [body.canonical_model_id, user.id, ...cols.map((c) => body[c] ?? null)],
    );
    reply.code(204).send();
  });

  fastify.delete('/admin/special-pricing/list-prices', { config: { public: true } }, async (req, reply) => {
    const user = await requireAdmin(req, reply, (fastify as any).controlDb, (fastify as any).authProvider);
    if (!user) return;
    const ctrl = (fastify as any).controlDb;
    const { model } = req.query as { model?: string };
    if (!model) {
      reply.code(400).send({ error: 'model_required' });
      return;
    }
    const res = await ctrl.query(`DELETE FROM model_list_prices WHERE canonical_model_id = $1`, [model]);
    if ((res.rowCount ?? 0) === 0) {
      reply.code(404).send({ error: 'entry_not_found' });
      return;
    }
    reply.code(204).send();
  });

  // What each provider really charged us against list, over the last 30 days.
  // Only calls where the provider reported the cost count; estimates are excluded.
  fastify.get('/admin/special-pricing/observed-discounts', { config: { public: true } }, async (req, reply) => {
    const user = await requireAdmin(req, reply, (fastify as any).controlDb, (fastify as any).authProvider);
    if (!user) return;
    const rows = await fanOutQuery<{ router: string; model: string; calls: number; cost_usd: number; list_cost_usd: number }>(
      `SELECT router, model, count(*)::int AS calls,
              sum(provider_cost_usd)::float8 AS cost_usd, sum(list_cost_usd)::float8 AS list_cost_usd
         FROM ai_usage_logs
        WHERE created_at > now() - interval '30 days' AND cost_source = 'upstream' AND list_cost_usd > 0
        GROUP BY router, model`,
    );
    const merged = new Map<string, (typeof rows)[number]>();
    for (const row of rows) {
      const key = `${row.router} ${row.model}`;
      const sum = merged.get(key);
      if (!sum) { merged.set(key, { ...row }); continue; }
      sum.calls += row.calls;
      sum.cost_usd += row.cost_usd;
      sum.list_cost_usd += row.list_cost_usd;
    }
    const entries = [...merged.values()]
      .map((e) => ({ ...e, discount_pct: (1 - e.cost_usd / e.list_cost_usd) * 100 }))
      .sort((a, b) => a.model.localeCompare(b.model) || a.router.localeCompare(b.router));
    return { entries };
  });

  // The org's switch and group. Omitted fields keep their value; a null group means the default one.
  fastify.patch('/admin/organizations/:id/special-pricing', { config: { public: true } }, async (req, reply) => {
    const user = await requireAdmin(req, reply, (fastify as any).controlDb, (fastify as any).authProvider);
    if (!user) return;
    const ctrl = (fastify as any).controlDb;
    const { id } = req.params as { id: string };
    const { special_pricing, special_pricing_group_id } = (req.body ?? {}) as Record<string, unknown>;
    if (special_pricing !== undefined && typeof special_pricing !== 'boolean') {
      reply.code(400).send({ error: 'special_pricing_required' });
      return;
    }
    if (special_pricing_group_id != null
        && !(typeof special_pricing_group_id === 'string' && UUID.test(special_pricing_group_id))) {
      reply.code(400).send({ error: 'group_not_found' });
      return;
    }
    const changes = Object.entries({ special_pricing, special_pricing_group_id }).filter(([, v]) => v !== undefined);
    if (changes.length === 0) {
      reply.code(400).send({ error: 'special_pricing_required' });
      return;
    }
    let res;
    try {
      res = await ctrl.query(
        `UPDATE organizations SET ${changes.map(([name], i) => `${name} = $${i + 2}`).join(', ')}, updated_at = now()
          WHERE id = $1 RETURNING id, special_pricing, special_pricing_group_id`,
        [id, ...changes.map(([, value]) => value)],
      );
    } catch (err) {
      if ((err as { code?: string }).code !== '23503') throw err; // foreign key: no such group
      reply.code(400).send({ error: 'group_not_found' });
      return;
    }
    if (res.rows.length === 0) {
      reply.code(404).send({ error: 'organization_not_found' });
      return;
    }
    const { id: _id, ...saved } = res.rows[0];
    await ctrl.query(
      `INSERT INTO billing_events (user_id, organization_id, event_type, metadata, created_at)
       VALUES ($1, $2, $3, $4, now())`,
      [
        user.id, id, special_pricing === undefined ? 'special_pricing_group_set' : 'special_pricing_toggled',
        JSON.stringify({ ...saved, admin: user.email }),
      ],
    );
    return res.rows[0];
  });
};

export default specialPricingRoutes;
