// Admin CRUD for the shared special-pricing book and default, and for each org's
// flag, own default and own per-model rates. See services/ai-router/special-pricing.ts for order.
// The book maps canonical Redis catalog ids (vendor/model — they contain '/',
// so the id travels in the body / query string, never as a path param) to a
// replacement markup percentage used instead of the global AI_MARKUP_PERCENT.
import type { FastifyPluginAsync } from 'fastify';
import { requireAdmin, type AdminUser } from '../../lib/admin-guard.js';

function isValidPct(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 200;
}

/** Audit an org's per-model rate change; null means the rate was removed. */
async function recordModelRate(
  ctrl: any, user: AdminUser, orgId: string, model: string, markupPct: number | null,
): Promise<void> {
  await ctrl.query(
    `INSERT INTO billing_events (user_id, organization_id, event_type, metadata, created_at)
     VALUES ($1, $2, 'special_pricing_model_rate_set', $3, now())`,
    [user.id, orgId, JSON.stringify({ canonical_model_id: model, markup_pct: markupPct, admin: user.email })],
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
        `SELECT default_markup_pct::float8 AS default_markup_pct FROM special_pricing_settings`,
      ),
    ]);
    return {
      entries: res.rows,
      default_markup_pct: settingsRes.rows[0]?.default_markup_pct ?? null,
    };
  });

  // Shared rate for special-pricing orgs when nothing more specific is set.
  // null clears it, which sends those calls back to the global markup.
  fastify.put('/admin/special-pricing/default', { config: { public: true } }, async (req, reply) => {
    const user = await requireAdmin(req, reply, (fastify as any).controlDb, (fastify as any).authProvider);
    if (!user) return;
    const ctrl = (fastify as any).controlDb;
    const { default_markup_pct } = (req.body ?? {}) as { default_markup_pct?: number | null };
    if (default_markup_pct !== null && !isValidPct(default_markup_pct)) {
      reply.code(400).send({ error: 'invalid_markup_pct' });
      return;
    }
    const res = await ctrl.query(
      `INSERT INTO special_pricing_settings (id, default_markup_pct, updated_by, updated_at)
       VALUES (true, $1, $2, now())
       ON CONFLICT (id)
       DO UPDATE SET default_markup_pct = EXCLUDED.default_markup_pct, updated_by = EXCLUDED.updated_by, updated_at = now()
       RETURNING default_markup_pct::float8 AS default_markup_pct`,
      [default_markup_pct, user.id],
    );
    return res.rows[0];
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
    // Each field is optional; an omitted one keeps its value. A null
    // special_markup_pct clears the org's own default.
    const { special_pricing, special_markup_pct } = (req.body ?? {}) as {
      special_pricing?: boolean; special_markup_pct?: number | null;
    };
    const setsRate = special_markup_pct !== undefined;
    if (special_pricing === undefined ? !setsRate : typeof special_pricing !== 'boolean') {
      reply.code(400).send({ error: 'special_pricing_required' });
      return;
    }
    if (setsRate && special_markup_pct !== null && !isValidPct(special_markup_pct)) {
      reply.code(400).send({ error: 'invalid_markup_pct' });
      return;
    }
    const res = await ctrl.query(
      `UPDATE organizations
          SET special_pricing = coalesce($1::boolean, special_pricing),
              special_markup_pct = CASE WHEN $2::boolean THEN $3::numeric ELSE special_markup_pct END,
              updated_at = now()
        WHERE id = $4
       RETURNING id, special_pricing, special_markup_pct::float8 AS special_markup_pct`,
      [special_pricing ?? null, setsRate, special_markup_pct ?? null, id],
    );
    if (res.rows.length === 0) {
      reply.code(404).send({ error: 'organization_not_found' });
      return;
    }
    await ctrl.query(
      `INSERT INTO billing_events (user_id, organization_id, event_type, metadata, created_at)
       VALUES ($1, $2, $3, $4, now())`,
      [
        user.id, id,
        special_pricing === undefined ? 'special_pricing_rate_set' : 'special_pricing_toggled',
        JSON.stringify({
          special_pricing: res.rows[0].special_pricing,
          special_markup_pct: res.rows[0].special_markup_pct,
          admin: user.email,
        }),
      ],
    );
    return res.rows[0];
  });

  // One org's own per-model rates. They win over the org's default and the book.
  fastify.get('/admin/organizations/:id/special-pricing/models', { config: { public: true } }, async (req, reply) => {
    const user = await requireAdmin(req, reply, (fastify as any).controlDb, (fastify as any).authProvider);
    if (!user) return;
    const ctrl = (fastify as any).controlDb;
    const { id } = req.params as { id: string };
    const res = await ctrl.query(
      `SELECT canonical_model_id, markup_pct::float8 AS markup_pct, updated_by, updated_at
         FROM organization_model_markups WHERE organization_id = $1 ORDER BY canonical_model_id`,
      [id],
    );
    return { entries: res.rows };
  });

  fastify.put('/admin/organizations/:id/special-pricing/models', { config: { public: true } }, async (req, reply) => {
    const user = await requireAdmin(req, reply, (fastify as any).controlDb, (fastify as any).authProvider);
    if (!user) return;
    const ctrl = (fastify as any).controlDb;
    const { id } = req.params as { id: string };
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
    // Selecting from organizations makes an unknown org a 404, not an FK error.
    const res = await ctrl.query(
      `INSERT INTO organization_model_markups (organization_id, canonical_model_id, markup_pct, updated_by, updated_at)
       SELECT id, $2, $3::numeric, $4::uuid, now() FROM organizations WHERE id = $1
       ON CONFLICT (organization_id, canonical_model_id)
       DO UPDATE SET markup_pct = EXCLUDED.markup_pct, updated_by = EXCLUDED.updated_by, updated_at = now()
       RETURNING canonical_model_id, markup_pct::float8 AS markup_pct, updated_by, updated_at`,
      [id, canonical_model_id, markup_pct, user.id],
    );
    if (res.rows.length === 0) {
      reply.code(404).send({ error: 'organization_not_found' });
      return;
    }
    await recordModelRate(ctrl, user, id, canonical_model_id, markup_pct);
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
      `DELETE FROM organization_model_markups WHERE organization_id = $1 AND canonical_model_id = $2`,
      [id, model],
    );
    if ((res.rowCount ?? 0) === 0) {
      reply.code(404).send({ error: 'entry_not_found' });
      return;
    }
    await recordModelRate(ctrl, user, id, model, null);
    reply.code(204).send();
  });
};

export default specialPricingRoutes;
