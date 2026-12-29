-- @scope: platform
-- 152: Special-pricing groups.
--
-- A special_pricing org pays its group's markups on provider cost, or the default
-- group's when it has none. Resolution order is documented on resolveMarkupPct() in
-- services/ai-router/special-pricing.ts.
--
-- The default group starts with the markups in special_model_markups, so no price
-- changes until an admin edits a rate. That table is not read after this; it stays
-- so the previous control-api keeps working until it is replaced. Rates edited there
-- after this migration runs are not carried over.
-- Additive: apply BEFORE deploying control-api, which reads these.

CREATE TABLE IF NOT EXISTS special_pricing_groups (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name               text NOT NULL CHECK (btrim(name) <> ''),
  is_default         boolean NOT NULL DEFAULT false,
  default_markup_pct numeric(6,3) CHECK (default_markup_pct >= 0 AND default_markup_pct <= 200), -- for models the group does not list
  updated_by         uuid, -- NULL for the group seeded here
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS special_pricing_groups_name_idx ON special_pricing_groups (lower(name));
CREATE UNIQUE INDEX IF NOT EXISTS special_pricing_groups_default_idx ON special_pricing_groups (is_default) WHERE is_default;

CREATE TABLE IF NOT EXISTS special_pricing_group_rates (
  group_id           uuid NOT NULL REFERENCES special_pricing_groups(id) ON DELETE CASCADE,
  canonical_model_id text NOT NULL,
  markup_pct         numeric(6,3) NOT NULL CHECK (markup_pct >= 0 AND markup_pct <= 200),
  updated_by         uuid NOT NULL,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, canonical_model_id)
);

-- NULL means the default group. No ON DELETE action: a group with orgs in it cannot
-- be deleted, which would change their prices.
ALTER TABLE organizations
  ADD COLUMN IF NOT EXISTS special_pricing_group_id uuid REFERENCES special_pricing_groups(id);
CREATE INDEX IF NOT EXISTS organizations_special_pricing_group_idx
  ON organizations (special_pricing_group_id) WHERE special_pricing_group_id IS NOT NULL;

-- Seed the default group once. A rerun must not bring back rates removed since.
WITH seeded AS (
  INSERT INTO special_pricing_groups (name, is_default)
  SELECT 'Default', true WHERE NOT EXISTS (SELECT 1 FROM special_pricing_groups WHERE is_default)
  RETURNING id
)
INSERT INTO special_pricing_group_rates (group_id, canonical_model_id, markup_pct, updated_by, updated_at)
SELECT seeded.id, m.canonical_model_id, m.markup_pct, m.updated_by, m.updated_at
  FROM seeded, special_model_markups m;
