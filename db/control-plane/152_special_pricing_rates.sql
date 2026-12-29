-- @scope: platform
-- 152: Per-customer and default rates for special pricing. A special_pricing org
-- is charged the first of these that is set:
--   1. organizations.special_markup_pct        (this customer's own rate)
--   2. special_model_markups.markup_pct        (shared per-model book, 106)
--   3. special_pricing_settings.default_markup_pct
--   4. global AI_MARKUP_PERCENT
-- Both new values start NULL, so nobody's price changes until an admin sets one.
-- Additive: apply BEFORE deploying control-api, which selects these columns.

ALTER TABLE organizations
  ADD COLUMN IF NOT EXISTS special_markup_pct numeric(6,3)
    CHECK (special_markup_pct >= 0 AND special_markup_pct <= 200);

-- Single-row table: the primary key can only be true.
CREATE TABLE IF NOT EXISTS special_pricing_settings (
  id                 boolean PRIMARY KEY DEFAULT true CHECK (id),
  default_markup_pct numeric(6,3) CHECK (default_markup_pct >= 0 AND default_markup_pct <= 200),
  updated_by         uuid NOT NULL,
  updated_at         timestamptz NOT NULL DEFAULT now()
);
