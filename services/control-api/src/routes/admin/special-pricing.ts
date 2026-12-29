// Admin CRUD for special pricing: shared rates and settings, model makers' list
// prices, and each org's flag, defaults and per-model rates. See services/ai-router/special-pricing.ts for order.
// The book maps canonical Redis catalog ids (vendor/model — they contain '/',
// so the id travels in the body / query string, never as a path param) to a
// replacement markup percentage used instead of the global AI_MARKUP_PERCENT.
import type { FastifyPluginAsync } from 'fastify';
import { requireAdmin, type AdminUser } from '../../lib/admin-guard.js';
import { fanOutQuery } from '../../services/region-resolver.js';

function isValidPct(v: unknown, max = 200): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max;
}

/** Settable percentages and their upper bounds. A field name is also its column name. */
const SHARED_PCTS = { default_discount_pct: 100, default_markup_pct: 200, min_markup_pct: 200 } as const;
const ORG_PCTS = { special_discount_pct: 100, special_markup_pct: 200 } as const;

/** The known percentage fields present in `body`, or null if any is invalid. Null values clear. */
function readPcts(body: Record<string, unknown>, fields: Record<string, number>): Array<[string, number | null]> | null {
  const present = Object.entries(fields).filter(([name]) => body[name] !== undefined);
  if (present.some(([name, max]) => body[name] !== null && !isValidPct(body[name], max))) return null;
  return present.map(([name]) => [name, body[name] as number | null]);
}

const BASE_RATES = ['input', 'cache_read', 'cache_write_5m', 'cache_write_1h', 'output'];
const LONG_FIELDS = ['long_prompt_threshold', ...BASE_RATES.map((r) => `long_${r}`)];
const isPositive = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v > 0;

async function audit(ctrl: any, user: AdminUser, orgId: string, event: string, metadata: object): Promise<void> {
  await ctrl.query(
    `INSERT INTO billing_events (user_id, organization_id, event_type, metadata, created_at)
     VALUES ($1, $2, $3, $4, now())`,
    [user.id, orgId, event, JSON.stringify({ ...metadata, admin: user.email })],
  );
}

const specialPricingRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/admin/special-pricing', { config: { public: true } }, async (req, reply) => {
    const user = await requireAdmin(req, reply, (fastify as any).controlDb, (fastify as any).authProvider);
    if (!user) return;
    const ctrl = (fastify as any).controlDb;
    const [res, settingsRes] = await Promise.all([
      ctrl.query(
        `SELECT canonical_model_id, markup_pct::float8 AS markup_pct, updated_by, updated_at
           FROM special_model_markups ORDER BY canonical_model_id`,
      ),
      ctrl.query(
        `SELECT default_discount_pct::float8 AS default_discount_pct,
                default_markup_pct::float8 AS default_markup_pct,
                min_markup_pct::float8 AS min_markup_pct
           FROM special_pricing_settings`,
      ),
    ]);
    const settings = settingsRes.rows[0]
      ?? { default_discount_pct: null, default_markup_pct: null, min_markup_pct: null };
    return { entries: res.rows, ...settings };
  });

  // Shared settings. Omitted fields keep their value; null clears one.
  fastify.patch('/admin/special-pricing/settings', { config: { public: true } }, async (req, reply) => {
    const user = await requireAdmin(req, reply, (fastify as any).controlDb, (fastify as any).authProvider);
    if (!user) return;
    const ctrl = (fastify as any).controlDb;
    const changes = readPcts((req.body ?? {}) as Record<string, unknown>, SHARED_PCTS);
    if (!changes || changes.length === 0) {
      reply.code(400).send({ error: 'invalid_pct' });
      return;
    }
    const cols = changes.map(([name]) => name);
    const res = await ctrl.query(
      `INSERT INTO special_pricing_settings (id, updated_by, ${cols.join(', ')})
       VALUES (true, $1, ${cols.map((_, i) => `$${i + 2}`).join(', ')})
       ON CONFLICT (id) DO UPDATE
          SET ${cols.map((c) => `${c} = EXCLUDED.${c}`).join(', ')}, updated_by = EXCLUDED.updated_by, updated_at = now()
       RETURNING default_discount_pct::float8 AS default_discount_pct,
                 default_markup_pct::float8 AS default_markup_pct,
                 min_markup_pct::float8 AS min_markup_pct`,
      [user.id, ...changes.map(([, value]) => value)],
    );
    return res.rows[0];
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

  fastify.put('/admin/special-pricing', { config: { public: true } }, async (req, reply) => {
    const user = await requireAdmin(req, reply, (fastify as any).controlDb, (fastify as any).authProvider);
    if (!user) return;
    const ctrl = (fastify as any).controlDb;
    const { canonical_model_id, markup_pct } = (req.body ?? {}) as {
      canonical_model_id?: string; markup_pct?: number;
    };
    if (!canonical_model_id || typeof canonical_model_id !== 'string') {
      reply.code(400).send({ error: 'canonical_model_id_required' });
      return;
    }
    if (!isValidPct(markup_pct)) {
      reply.code(400).send({ error: 'invalid_markup_pct' });
      return;
    }
    const res = await ctrl.query(
      `INSERT INTO special_model_markups (canonical_model_id, markup_pct, updated_by, updated_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (canonical_model_id)
       DO UPDATE SET markup_pct = EXCLUDED.markup_pct, updated_by = EXCLUDED.updated_by, updated_at = now()
       RETURNING canonical_model_id, markup_pct::float8 AS markup_pct, updated_by, updated_at`,
      [canonical_model_id, markup_pct, user.id],
    );
    return { entry: res.rows[0] };
  });

  fastify.delete('/admin/special-pricing', { config: { public: true } }, async (req, reply) => {
    const user = await requireAdmin(req, reply, (fastify as any).controlDb, (fastify as any).authProvider);
    if (!user) return;
    const ctrl = (fastify as any).controlDb;
    const { model } = req.query as { model?: string };
    if (!model) {
      reply.code(400).send({ error: 'model_required' });
      return;
    }
    const res = await ctrl.query(
      `DELETE FROM special_model_markups WHERE canonical_model_id = $1`,
      [model],
    );
    if ((res.rowCount ?? 0) === 0) {
      reply.code(404).send({ error: 'entry_not_found' });
      return;
    }
    reply.code(204).send();
  });

  fastify.patch('/admin/organizations/:id/special-pricing', { config: { public: true } }, async (req, reply) => {
    const user = await requireAdmin(req, reply, (fastify as any).controlDb, (fastify as any).authProvider);
    if (!user) return;
    const ctrl = (fastify as any).controlDb;
    const { id } = req.params as { id: string };
    // Every field is optional; an omitted one keeps its value, null clears a rate.
    const body = (req.body ?? {}) as Record<string, unknown>;
    const { special_pricing } = body;
    if (special_pricing !== undefined && typeof special_pricing !== 'boolean') {
      reply.code(400).send({ error: 'special_pricing_required' });
      return;
    }
    const pcts = readPcts(body, ORG_PCTS);
    if (!pcts) {
      reply.code(400).send({ error: 'invalid_pct' });
      return;
    }
    const changes: Array<[string, unknown]> = [
      ...(special_pricing === undefined ? [] : [['special_pricing', special_pricing] as [string, unknown]]),
      ...pcts,
    ];
    if (changes.length === 0) {
      reply.code(400).send({ error: 'special_pricing_required' });
      return;
    }
    const res = await ctrl.query(
      `UPDATE organizations SET ${changes.map(([name], i) => `${name} = $${i + 2}`).join(', ')}, updated_at = now()
        WHERE id = $1
       RETURNING id, special_pricing, special_discount_pct::float8 AS special_discount_pct,
                 special_markup_pct::float8 AS special_markup_pct`,
      [id, ...changes.map(([, value]) => value)],
    );
    if (res.rows.length === 0) {
      reply.code(404).send({ error: 'organization_not_found' });
      return;
    }
    const { id: _id, ...saved } = res.rows[0];
    await audit(ctrl, user, id, special_pricing === undefined ? 'special_pricing_rate_set' : 'special_pricing_toggled', saved);
    return res.rows[0];
  });

  // One org's own per-model rates. Each is a discount off list or a markup on cost.
  fastify.get('/admin/organizations/:id/special-pricing/models', { config: { public: true } }, async (req, reply) => {
    const user = await requireAdmin(req, reply, (fastify as any).controlDb, (fastify as any).authProvider);
    if (!user) return;
    const ctrl = (fastify as any).controlDb;
    const { id } = req.params as { id: string };
    const res = await ctrl.query(
      `SELECT canonical_model_id, discount_pct::float8 AS discount_pct, markup_pct::float8 AS markup_pct, updated_by, updated_at
         FROM organization_model_rates WHERE organization_id = $1 ORDER BY canonical_model_id`,
      [id],
    );
    return { entries: res.rows };
  });

  fastify.put('/admin/organizations/:id/special-pricing/models', { config: { public: true } }, async (req, reply) => {
    const user = await requireAdmin(req, reply, (fastify as any).controlDb, (fastify as any).authProvider);
    if (!user) return;
    const ctrl = (fastify as any).controlDb;
    const { id } = req.params as { id: string };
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
    // Selecting from organizations makes an unknown org a 404, not an FK error.
    const res = await ctrl.query(
      `INSERT INTO organization_model_rates (organization_id, canonical_model_id, discount_pct, markup_pct, updated_by)
       SELECT id, $2, $3::numeric, $4::numeric, $5::uuid FROM organizations WHERE id = $1
       ON CONFLICT (organization_id, canonical_model_id)
       DO UPDATE SET discount_pct = EXCLUDED.discount_pct, markup_pct = EXCLUDED.markup_pct, updated_by = EXCLUDED.updated_by, updated_at = now()
       RETURNING canonical_model_id, discount_pct::float8 AS discount_pct, markup_pct::float8 AS markup_pct, updated_by, updated_at`,
      [id, canonical_model_id, discount_pct ?? null, markup_pct ?? null, user.id],
    );
    if (res.rows.length === 0) {
      reply.code(404).send({ error: 'organization_not_found' });
      return;
    }
    await audit(ctrl, user, id, 'special_pricing_model_rate_set', {
      canonical_model_id, discount_pct: discount_pct ?? null, markup_pct: markup_pct ?? null,
    });
    return { entry: res.rows[0] };
  });

  fastify.delete('/admin/organizations/:id/special-pricing/models', { config: { public: true } }, async (req, reply) => {
    const user = await requireAdmin(req, reply, (fastify as any).controlDb, (fastify as any).authProvider);
    if (!user) return;
    const ctrl = (fastify as any).controlDb;
    const { id } = req.params as { id: string };
    const { model } = req.query as { model?: string };
    if (!model) {
      reply.code(400).send({ error: 'model_required' });
      return;
    }
    const res = await ctrl.query(
      `DELETE FROM organization_model_rates WHERE organization_id = $1 AND canonical_model_id = $2`,
      [id, model],
    );
    if ((res.rowCount ?? 0) === 0) {
      reply.code(404).send({ error: 'entry_not_found' });
      return;
    }
    await audit(ctrl, user, id, 'special_pricing_model_rate_removed', { canonical_model_id: model });
    reply.code(204).send();
  });
};

export default specialPricingRoutes;
