import { describe, it, expect } from 'vitest';
import {
  anthropicTokens, chatTokens, listCostUsd, priceCall, pricePerMtok, reserveForCall,
  type ListPrice, type PricingContext,
} from './list-pricing.js';

const FLAT: ListPrice = {
  rates: { input: 2, cacheRead: 0.2, cacheWrite5m: 2.5, cacheWrite1h: 4, output: 10 },
  longPrompt: null,
};
const TIERED: ListPrice = {
  ...FLAT,
  longPrompt: { threshold: 1000, rates: { input: 4, cacheRead: 0.4, cacheWrite5m: 5, cacheWrite1h: 8, output: 15 } },
};
const M = 1_000_000;
const tokens = (t: object) => ({ input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, ...t });
const ctx = (over: Partial<PricingContext> = {}): PricingContext => ({
  markupPct: 20, markupSource: 'special', listPrice: FLAT, listTerms: { discountPct: 25, minMarkupPct: 10 }, ...over,
});

describe('token split', () => {
  it('takes cached and cache-write tokens out of prompt_tokens', () => {
    const usage = { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 600, cache_write_tokens: 100 } };
    expect(chatTokens(usage, 'openai/gpt-x')).toEqual(tokens({ input: 300, cacheRead: 600, cacheWrite5m: 100, output: 50 }));
  });

  it('gives the same split when a Claude gateway reports prompt_tokens without cached tokens', () => {
    const inclusive = { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 600, cache_write_tokens: 100 } };
    const exclusive = {
      prompt_tokens: 300, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 600 },
      claude_cache_creation_5_m_tokens: 100, claude_cache_creation_1_h_tokens: 0,
    };
    const model = 'anthropic/claude-x';
    expect(chatTokens(exclusive, model)).toEqual(chatTokens(inclusive, model));
  });

  it('ignores the Claude fields on other models, whose prompt_tokens includes cached', () => {
    const usage = { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 600 }, claude_cache_creation_5_m_tokens: 0 };
    expect(chatTokens(usage, 'openai/gpt-x')).toEqual(tokens({ input: 400, cacheRead: 600 }));
  });

  it('splits native usage by cache-write TTL', () => {
    const usage = {
      input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 600, cache_creation_input_tokens: 100,
      cache_creation: { ephemeral_5m_input_tokens: 70, ephemeral_1h_input_tokens: 30 },
    };
    expect(anthropicTokens(usage)).toEqual(tokens({ input: 10, output: 5, cacheRead: 600, cacheWrite5m: 70, cacheWrite1h: 30 }));
  });

  it.each([undefined, null, {}, { prompt_tokens: 0, completion_tokens: 0 }])('is null when %j reports no tokens', (raw) => {
    expect(chatTokens(raw, 'm/a')).toBeNull();
    expect(anthropicTokens(raw)).toBeNull();
  });
});

describe('listCostUsd', () => {
  it('prices each kind of token at its own rate', () => {
    expect(listCostUsd(FLAT, tokens({ input: M, cacheRead: M, cacheWrite5m: M, cacheWrite1h: M, output: M }))).toBeCloseTo(18.7, 9);
  });

  it('uses long rates for the whole request only above the threshold, counting cached tokens', () => {
    expect(listCostUsd(TIERED, tokens({ input: 400, cacheRead: 600 }))).toBeCloseTo((400 * 2 + 600 * 0.2) / M, 12);
    expect(listCostUsd(TIERED, tokens({ input: 401, cacheRead: 600, output: 10 })))
      .toBeCloseTo((401 * 4 + 600 * 0.4 + 10 * 15) / M, 12);
  });
});

describe('priceCall', () => {
  const call = tokens({ input: M }); // $2 at list, $1.50 at 25% off

  it('charges the discounted list price, whatever the provider cost', () => {
    const expected = { usd: 1.5, listCostUsd: 2, markupPct: null, source: 'list' };
    expect(priceCall(ctx(), 1, call)).toEqual(expected);
    expect(priceCall(ctx(), 1.3, call)).toEqual(expected);
  });

  it('never charges less than cost plus the minimum markup', () => {
    const r = priceCall(ctx(), 2, call);
    expect(r).toMatchObject({ listCostUsd: 2, markupPct: 10, source: 'list_floor' });
    expect(r.usd).toBeCloseTo(2.2, 9);
  });

  it('charges cost plus markup without list terms, and still records list', () => {
    const r = priceCall(ctx({ listTerms: null }), 1, call);
    expect(r).toEqual({ usd: 1.2, listCostUsd: 2, markupPct: 20, source: 'special' });
  });

  it('charges cost plus markup when no tokens were reported', () => {
    expect(priceCall(ctx(), 1, null)).toEqual({ usd: 1.2, listCostUsd: null, markupPct: 20, source: 'special' });
  });
});

describe('reserveForCall', () => {
  it('covers the discounted list price when it is above cost plus markup', () => {
    expect(reserveForCall(ctx(), 0.5, M, 0)).toBeCloseTo(1.5, 9);
  });
  it('covers cost plus markup, which applies if no tokens are reported', () => {
    expect(reserveForCall(ctx(), 1.4, M, 0)).toBeCloseTo(1.68, 9);
  });
});

it('pricePerMtok quotes the normal rate, not the long-prompt one', () => {
  expect(pricePerMtok(ctx({ listPrice: TIERED }), 'input', 1)).toBeCloseTo(1.5, 9);
});
