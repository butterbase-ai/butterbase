-- @scope: platform
-- 152: Special-pricing groups, priced off the model maker's list price.
--
-- A special_pricing org pays its group's rates, or the default group's when it has
-- none. A rate is a discount off list (needs a row in model_list_prices and
-- special_pricing_settings.min_markup_pct) or a markup on our cost. Resolution order
-- is documented on resolvePricing() in services/ai-router/special-pricing.ts.
--
-- The default group starts with the markups in special_model_markups, so no price
-- changes until an admin edits a rate. That table is not read after this; it stays
-- so the previous control-api keeps working until it is replaced. Rates edited there
-- after this migration runs are not carried over.
-- Additive: apply BEFORE deploying control-api, which reads these.

CREATE TABLE IF NOT EXISTS special_pricing_groups (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                 text NOT NULL CHECK (btrim(name) <> ''),
  is_default           boolean NOT NULL DEFAULT false,
  -- For models the group does not list: a discount when the model has a list
  -- price, a markup when it does not.
  default_discount_pct numeric(6,3) CHECK (default_discount_pct >= 0 AND default_discount_pct <= 100),
  default_markup_pct   numeric(6,3) CHECK (default_markup_pct >= 0 AND default_markup_pct <= 200),
  updated_by           uuid, -- NULL for the group seeded here
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS special_pricing_groups_name_idx ON special_pricing_groups (lower(name));
CREATE UNIQUE INDEX IF NOT EXISTS special_pricing_groups_default_idx ON special_pricing_groups (is_default) WHERE is_default;

CREATE TABLE IF NOT EXISTS special_pricing_group_rates (
  group_id           uuid NOT NULL REFERENCES special_pricing_groups(id) ON DELETE CASCADE,
  canonical_model_id text NOT NULL,
  discount_pct       numeric(6,3) CHECK (discount_pct >= 0 AND discount_pct <= 100),
  markup_pct         numeric(6,3) CHECK (markup_pct >= 0 AND markup_pct <= 200),
  updated_by         uuid NOT NULL,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, canonical_model_id),
  CHECK (num_nonnulls(discount_pct, markup_pct) = 1)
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

-- Single-row table: the primary key can only be true.
CREATE TABLE IF NOT EXISTS special_pricing_settings (
  id             boolean PRIMARY KEY DEFAULT true CHECK (id),
  min_markup_pct numeric(6,3) CHECK (min_markup_pct >= 0 AND min_markup_pct <= 200),
  updated_by     uuid NOT NULL,
  updated_at     timestamptz NOT NULL DEFAULT now()
);

-- Model makers' published prices, USD per million tokens. A row must be complete:
-- a model with any unknown rate has no row and is charged cost plus markup.
-- For a maker that does not charge extra for cache writes, enter the input price.
CREATE TABLE IF NOT EXISTS model_list_prices (
  canonical_model_id    text PRIMARY KEY,
  input                 numeric(14,6) NOT NULL CHECK (input > 0),
  cache_read            numeric(14,6) NOT NULL CHECK (cache_read > 0),
  cache_write_5m        numeric(14,6) NOT NULL CHECK (cache_write_5m > 0),
  cache_write_1h        numeric(14,6) NOT NULL CHECK (cache_write_1h > 0),
  output                numeric(14,6) NOT NULL CHECK (output > 0),
  -- Prompts over this many tokens pay the long_* rates for the whole request.
  -- NULL states that the price is the same at every prompt length.
  long_prompt_threshold integer CHECK (long_prompt_threshold > 0),
  long_input            numeric(14,6) CHECK (long_input > 0),
  long_cache_read       numeric(14,6) CHECK (long_cache_read > 0),
  long_cache_write_5m   numeric(14,6) CHECK (long_cache_write_5m > 0),
  long_cache_write_1h   numeric(14,6) CHECK (long_cache_write_1h > 0),
  long_output           numeric(14,6) CHECK (long_output > 0),
  source_url            text NOT NULL,
  verified_at           date NOT NULL,
  updated_by            uuid, -- NULL for rows seeded here
  CHECK (num_nonnulls(long_prompt_threshold, long_input, long_cache_read, long_cache_write_5m,
                      long_cache_write_1h, long_output) IN (0, 6))
);

-- Seed: Anthropic's published prices. Other makers are added in admin once checked.
INSERT INTO model_list_prices
  (canonical_model_id, input, cache_write_5m, cache_write_1h, cache_read, output, source_url, verified_at)
SELECT 'anthropic/' || m, i, w5, w1, r, o,
       'https://platform.claude.com/docs/en/about-claude/pricing', DATE '2026-12-29'
  FROM (VALUES
    ('claude-fable-5.2',  8,   10,    16,  0.20, 40),
    ('claude-fable-5.1', 10,   12.5,  20,  0.25, 50),
    ('claude-fable-5',   10,   12.5,  20,  1,    50),
    ('claude-opus-5.6',   4,    5,     8,  0.20, 20),
    ('claude-opus-5.5',   4,    5,     8,  0.20, 20),
    ('claude-opus-5',     5,    6.25, 10,  0.50, 25),
    ('claude-opus-4.8',   5,    6.25, 10,  0.50, 25),
    ('claude-opus-4.7',   5,    6.25, 10,  0.50, 25),
    ('claude-opus-4.6',   5,    6.25, 10,  0.50, 25),
    ('claude-opus-4.5',   5,    6.25, 10,  0.50, 25),
    ('claude-sonnet-5.6', 2,    2.5,   4,  0.10, 10),
    ('claude-sonnet-5.5', 2,    2.5,   4,  0.10, 10),
    ('claude-sonnet-5',   2,    2.5,   4,  0.20, 10),
    ('claude-sonnet-4.6', 3,    3.75,  6,  0.30, 15),
    ('claude-haiku-4.5',  1,    1.25,  2,  0.10,  5)
  ) AS v(m, i, w5, w1, r, o)
ON CONFLICT (canonical_model_id) DO NOTHING;

INSERT INTO model_list_prices VALUES
  ('anthropic/claude-haiku-5.5', 0.10, 0.01, 0.125, 0.20, 0.50,
   100000, 0.50, 0.05, 0.625, 1, 2.50,
   'https://platform.claude.com/docs/en/about-claude/pricing', DATE '2026-12-29', NULL)
ON CONFLICT (canonical_model_id) DO NOTHING;
