// Pricing off the model maker's list price, for special-pricing orgs.
//
// The customer pays a discount off list, never less than our cost plus a minimum
// markup. List price depends only on the model and the tokens used, so the price
// does not change with the provider that serves the call unless the minimum applies.

import { applyMarkup } from './markup.js';
import type { MarkupSource } from './special-pricing.js';

/** USD per million tokens. */
export interface TokenRates {
  input: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  output: number;
}

/** A complete list price. Models with any unknown rate have no ListPrice at all. */
export interface ListPrice {
  rates: TokenRates;
  /** Rates for the whole request once the prompt exceeds `threshold`; null when price is flat. */
  longPrompt: { threshold: number; rates: TokenRates } | null;
}

/** An org's terms for models that have a list price. */
export interface ListTerms {
  discountPct: number;
  minMarkupPct: number;
}

/** Disjoint token counts: no token appears in two fields. */
export interface TokenBreakdown {
  input: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  output: number;
}

/** What a RouteContext needs to price a call. */
export interface PricingContext {
  markupPct: number;
  markupSource: MarkupSource;
  /** The model's list price. Recorded on every call; used to charge only when `listTerms` is set. */
  listPrice?: ListPrice | null;
  listTerms?: ListTerms | null;
}

export interface Charge {
  usd: number;
  /** What the call would cost at the maker's list price; null when unknown. */
  listCostUsd: number | null;
  /** Null for list-priced calls, where no markup produced the charge. */
  markupPct: number | null;
  source: MarkupSource | 'list' | 'list_floor';
}

const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

function orNull(t: TokenBreakdown): TokenBreakdown | null {
  return t.input + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h + t.output > 0 ? t : null;
}

/**
 * Split a raw chat-completions `usage` object. Null when it reports no tokens.
 *
 * `prompt_tokens` includes cached and cache-write tokens, except for Claude via
 * one-api style gateways: those report the Anthropic `input_tokens`, which
 * excludes both, and mark it with `claude_cache_creation_*` fields.
 * When the write TTL is not reported, writes count as 5-minute, the cheaper rate.
 */
export function chatTokens(raw: unknown, model: string): TokenBreakdown | null {
  const u = (raw ?? {}) as Record<string, any>;
  const prompt = count(u.prompt_tokens);
  const output = count(u.completion_tokens);
  const cacheRead = count(u.prompt_tokens_details?.cached_tokens);
  const hasClaudeFields =
    typeof u.claude_cache_creation_5_m_tokens === 'number' ||
    typeof u.claude_cache_creation_1_h_tokens === 'number';
  if (hasClaudeFields && model.startsWith('anthropic/')) {
    return orNull({
      input: prompt, cacheRead, output,
      cacheWrite5m: count(u.claude_cache_creation_5_m_tokens),
      cacheWrite1h: count(u.claude_cache_creation_1_h_tokens),
    });
  }
  const cacheWrite5m = count(u.prompt_tokens_details?.cache_write_tokens);
  return orNull({
    input: Math.max(0, prompt - cacheRead - cacheWrite5m), cacheRead, cacheWrite5m, cacheWrite1h: 0, output,
  });
}

/** Split a raw Anthropic Messages `usage` object, whose counts are already disjoint. */
export function anthropicTokens(raw: unknown): TokenBreakdown | null {
  const u = (raw ?? {}) as Record<string, any>;
  const cacheWrite1h = count(u.cache_creation?.ephemeral_1h_input_tokens);
  return orNull({
    input: count(u.input_tokens),
    cacheRead: count(u.cache_read_input_tokens),
    cacheWrite5m: Math.max(0, count(u.cache_creation_input_tokens) - cacheWrite1h),
    cacheWrite1h,
    output: count(u.output_tokens),
  });
}

export function listCostUsd(price: ListPrice, t: TokenBreakdown): number {
  const promptSize = t.input + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h;
  const r = price.longPrompt && promptSize > price.longPrompt.threshold ? price.longPrompt.rates : price.rates;
  return (
    t.input * r.input + t.cacheRead * r.cacheRead + t.cacheWrite5m * r.cacheWrite5m
    + t.cacheWrite1h * r.cacheWrite1h + t.output * r.output
  ) / 1_000_000;
}

/**
 * What to charge for a call that cost us `costUsd`. Falls back to cost plus
 * markup when the org has no list pricing for this model, or when the provider
 * reported no tokens to price.
 */
export function priceCall(ctx: PricingContext, costUsd: number, tokens: TokenBreakdown | null): Charge {
  const terms = ctx.listTerms;
  const listCost = ctx.listPrice && tokens ? listCostUsd(ctx.listPrice, tokens) : null;
  if (!terms || listCost === null) {
    return {
      usd: applyMarkup(costUsd, ctx.markupPct), listCostUsd: listCost,
      markupPct: ctx.markupPct, source: ctx.markupSource,
    };
  }
  const discounted = listCost * (1 - terms.discountPct / 100);
  const floor = applyMarkup(costUsd, terms.minMarkupPct);
  return floor > discounted
    ? { usd: floor, listCostUsd: listCost, markupPct: terms.minMarkupPct, source: 'list_floor' }
    : { usd: discounted, listCostUsd: listCost, markupPct: null, source: 'list' };
}

/** Credits to hold before a call, given the worst-case provider cost. */
export function reserveForCall(
  ctx: PricingContext, worstCostUsd: number, promptTokens: number, maxTokens: number,
): number {
  const markedUp = worstCostUsd * (1 + ctx.markupPct / 100);
  if (!ctx.listPrice || !ctx.listTerms) return markedUp;
  const tokens = { input: promptTokens, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: maxTokens };
  // The call may still settle at cost plus markup, so hold enough for either.
  return Math.max(markedUp, priceCall(ctx, worstCostUsd, tokens).usd);
}

/** The org's price per million input or output tokens at normal prompt length, for display. */
export function pricePerMtok(ctx: PricingContext, kind: 'input' | 'output', costPerMtok: number): number {
  // Priced as one token so a long-prompt threshold is not crossed.
  const tokens = { input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, [kind]: 1 };
  return priceCall(ctx, costPerMtok / 1_000_000, tokens).usd * 1_000_000;
}
