// Admin CRUD for special-pricing groups and which group each org is in. How a markup
// is chosen is documented in services/ai-router/special-pricing.ts.
// Model ids are canonical Redis catalog ids (vendor/model). They contain '/', so they
// travel in the body or query string, never as a path param.
import type { FastifyPluginAsync } from 'fastify';
import { requireAdmin } from '../../lib/admin-guard.js';
import { readCatalogEntry } from '../../services/ai-router/catalog.js';
import { getRedisClient } from '../../services/redis.js';
import { fanOutQuery } from '../../services/region-resolver.js';

function isValidPct(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 200;
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const GROUP_COLUMNS = 'id, name, is_default, default_markup_pct::float8 AS default_markup_pct';

const specialPricingRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/admin/special-pricing', { config: { public: true } }, async (req, reply) => {
    const user = await requireAdmin(req, reply, (fastify as any).controlDb, (fastify as any).authProvider);
    if (!user) return;
    const ctrl = (fastify as any).controlDb;
    const [groups, rates, orgs] = await Promise.all([
      ctrl.query(`SELECT ${GROUP_COLUMNS} FROM special_pricing_groups ORDER BY is_default DESC, lower(name)`),
      ctrl.query(
        `SELECT group_id, canonical_model_id, markup_pct::float8 AS markup_pct, updated_by, updated_at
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
    ]);
    const inGroup = (rows: any[], groupId: string) =>
      rows.filter((row) => row.group_id === groupId).map(({ group_id: _groupId, ...row }) => row);
    return {
      groups: groups.rows.map((g: any) => ({
        ...g, rates: inGroup(rates.rows, g.id), organizations: inGroup(orgs.rows, g.id),
      })),
    };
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

  // The markup for models the group does not list. null clears it.
  fastify.patch('/admin/special-pricing/groups/:groupId', { config: { public: true } }, async (req, reply) => {
    const user = await requireAdmin(req, reply, (fastify as any).controlDb, (fastify as any).authProvider);
    if (!user) return;
    const ctrl = (fastify as any).controlDb;
    const { groupId } = req.params as { groupId: string };
    const { default_markup_pct } = (req.body ?? {}) as { default_markup_pct?: unknown };
    if (default_markup_pct !== null && !isValidPct(default_markup_pct)) {
      reply.code(400).send({ error: 'invalid_markup_pct' });
      return;
    }
    const res = UUID.test(groupId)
      ? await ctrl.query(
          `UPDATE special_pricing_groups SET default_markup_pct = $2, updated_by = $3, updated_at = now()
            WHERE id = $1 RETURNING ${GROUP_COLUMNS}`,
          [groupId, default_markup_pct, user.id],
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

  fastify.put('/admin/special-pricing/groups/:groupId/rates', { config: { public: true } }, async (req, reply) => {
    const user = await requireAdmin(req, reply, (fastify as any).controlDb, (fastify as any).authProvider);
    if (!user) return;
    const ctrl = (fastify as any).controlDb;
    const { groupId } = req.params as { groupId: string };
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
    // Selecting from the groups makes an unknown group a 404, not an FK error.
    const res = UUID.test(groupId)
      ? await ctrl.query(
          `INSERT INTO special_pricing_group_rates (group_id, canonical_model_id, markup_pct, updated_by)
           SELECT id, $2, $3::numeric, $4::uuid FROM special_pricing_groups WHERE id = $1
           ON CONFLICT (group_id, canonical_model_id)
           DO UPDATE SET markup_pct = EXCLUDED.markup_pct, updated_by = EXCLUDED.updated_by, updated_at = now()
           RETURNING canonical_model_id, markup_pct::float8 AS markup_pct, updated_by, updated_at`,
          [groupId, canonical_model_id, markup_pct, user.id],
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

  // What providers charge us for each model compared with its OpenRouter price, which
  // stands in for the official price. For display only: nothing here affects a charge.
  //
  // Uses each model's latest calls where the provider reported the real cost. Calls
  // with cached or very long prompts are left out: those tokens have other prices, and
  // the catalog holds only the basic input and output price.
  fastify.get('/admin/special-pricing/model-costs', { config: { public: true } }, async (req, reply) => {
    const user = await requireAdmin(req, reply, (fastify as any).controlDb, (fastify as any).authProvider);
    if (!user) return;
    const rows = await fanOutQuery<{
      model: string; calls: number; prompt_tokens: number; completion_tokens: number; cost_usd: number;
    }>(
      `SELECT model, count(*)::int AS calls, sum(prompt_tokens)::float8 AS prompt_tokens,
              sum(completion_tokens)::float8 AS completion_tokens, sum(provider_cost_usd)::float8 AS cost_usd
         FROM (SELECT model, prompt_tokens, completion_tokens, provider_cost_usd,
                      row_number() OVER (PARTITION BY model ORDER BY created_at DESC) AS n
                 FROM ai_usage_logs
                WHERE created_at > now() - interval '30 days'
                  AND modality = 'chat' AND cost_source = 'upstream' AND provider_cost_usd > 0
                  AND coalesce(cache_read_input_tokens, 0) = 0
                  AND coalesce(cache_creation_input_tokens, 0) = 0
                  AND prompt_tokens <= 100000) recent
        WHERE n <= 200
        GROUP BY model`,
    );
    const byModel = new Map<string, (typeof rows)[number]>();
    for (const row of rows) {
      const sum = byModel.get(row.model);
      if (!sum) { byModel.set(row.model, { ...row }); continue; }
      sum.calls += row.calls;
      sum.prompt_tokens += row.prompt_tokens;
      sum.completion_tokens += row.completion_tokens;
      sum.cost_usd += row.cost_usd;
    }
    const redis = getRedisClient();
    const entries = await Promise.all([...byModel.values()].map(async (row) => {
      const catalog = await readCatalogEntry(redis, row.model);
      const price = catalog?.routers.find((router) => router.name === 'openrouter');
      const official = price
        ? (row.prompt_tokens * price.promptPricePerMtok + row.completion_tokens * price.completionPricePerMtok) / 1_000_000
        : 0;
      return official > 0
        ? [{ canonical_model_id: row.model, calls: row.calls, cost_vs_official: row.cost_usd / official }]
        : [];
    }));
    return { entries: entries.flat().sort((a, b) => a.canonical_model_id.localeCompare(b.canonical_model_id)) };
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
