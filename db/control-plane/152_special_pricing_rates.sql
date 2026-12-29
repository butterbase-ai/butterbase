-- @scope: platform
-- 152: Special-pricing rates per customer, priced off the model maker's list price.
--
-- A special_pricing org pays a discount off list when the model is in
-- model_list_prices, special_pricing_settings.min_markup_pct is set, and a
-- discount applies. It never pays less than our cost plus min_markup_pct.
-- Otherwise it pays cost plus a markup. Resolution order for both is documented
-- on resolvePricing() in services/ai-router/special-pricing.ts.
--
-- Every new rate starts unset, so nobody's price changes until an admin sets one.
-- Additive: apply BEFORE deploying control-api, which reads these.

ALTER TABLE organizations
  ADD COLUMN IF NOT EXISTS special_discount_pct numeric(6,3)
    CHECK (special_discount_pct >= 0 AND special_discount_pct <= 100),
  ADD COLUMN IF NOT EXISTS special_markup_pct numeric(6,3)
    CHECK (special_markup_pct >= 0 AND special_markup_pct <= 200);

-- One org's exception for one model: a discount off list or a markup on cost.
CREATE TABLE IF NOT EXISTS organization_model_rates (
  organization_id    uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  canonical_model_id text NOT NULL,
  discount_pct       numeric(6,3) CHECK (discount_pct >= 0 AND discount_pct <= 100),
  markup_pct         numeric(6,3) CHECK (markup_pct >= 0 AND markup_pct <= 200),
  updated_by         uuid NOT NULL,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, canonical_model_id),
  CHECK (num_nonnulls(discount_pct, markup_pct) = 1)
);

-- Single-row table: the primary key can only be true.
CREATE TABLE IF NOT EXISTS special_pricing_settings (
  id                   boolean PRIMARY KEY DEFAULT true CHECK (id),
  default_discount_pct numeric(6,3) CHECK (default_discount_pct >= 0 AND default_discount_pct <= 100),
  default_markup_pct   numeric(6,3) CHECK (default_markup_pct >= 0 AND default_markup_pct <= 200),
  min_markup_pct       numeric(6,3) CHECK (min_markup_pct >= 0 AND min_markup_pct <= 200),
  updated_by           uuid NOT NULL,
  updated_at           timestamptz NOT NULL DEFAULT now()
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
