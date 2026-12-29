-- @scope: runtime
-- 064: Record each call at the model maker's list price, next to what the
-- provider charged us (provider_cost_usd). Where cost_source = 'upstream',
-- 1 - provider_cost_usd / list_cost_usd is the discount that provider gave us.
-- NULL when we have no complete list price for the model.
-- Apply BEFORE deploying control-api: its usage-log insert names this column.
SET LOCAL lock_timeout = '5s';

ALTER TABLE ai_usage_logs ADD COLUMN IF NOT EXISTS list_cost_usd NUMERIC(20,8);
