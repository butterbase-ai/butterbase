import type pg from 'pg';
import type { Redis } from 'ioredis';
import { readCatalogEntry, readEnabledRouters } from './catalog.js';
import { normalizedVideoSkuRate } from './video-sku-pricing.js';
import { rankRoutersForModel, rankRoutersPresenceMode, rankRoutersWaterfall, estimateWorstCaseUsd, pickStickyRouter } from './select.js';
import { markSlotDown, readDownSlots, COOLDOWN_TRIGGER_KINDS } from './slot-cooldown.js';
import {
  createStickyBindingsFromRedis,
  hashCacheablePrefix,
  prefixKey,
  sessionKey,
  ttlSecondsFor,
  type StickyBindings,
} from './sticky-bindings.js';
import { stripUnsupportedSamplingParams } from './model-param-policy.js';
import { config } from '../../config.js';
import { estimatePromptTokens } from './tokenizer.js';
import { applyMarkup } from './markup.js';
import type { MarkupSource } from './special-pricing.js';
import { acquireForEstimatedCost, acquireNominal, settleAfterCall, leaseTtlSeconds, InsufficientCreditsError } from './billing-gate.js';
import { promoFundedRouter, recordPromoSpend } from './promo-coverage-registry.js';
import { writeAiUsageRow } from './usage-log.js';
import { classifyCostSource, type CostSource } from './cost-source.js';
import { pickProviderCost } from './adapters/openrouter.js';
import { logAuditEvent } from '../audit/audit-events-service.js';
import { maybeTriggerAutoRefill } from '../auto-refill-service.js';
import { maybeSendCreditsEmail } from '../credits-email.js';
import { sendBillingEmail } from '../auth/email-service.js';
import { AdapterError, type RouterAdapter, type AdapterResult, type AdapterUsage, type ChatCompletionRequest, type EmbeddingRequest, type VideoGenerationRequest, type VideoSubmitResult, type VideoPollResult, type ImageGenerationRequest, type ImageSubmitResult, type ImagePollResult, type DecisionRequest } from './adapters/types.js';
import type { RouterName } from './normalize.js';

// Error kinds that must trigger fallover to the next candidate provider.
// `insufficient_credits` means the *upstream provider's* account is out — not
// the caller's — so we should transparently try the next provider before ever
// surfacing anything to the client. Adapters set this via HTTP 402 or via
// body-level detection of new-api / OpenAI / Anthropic credit-exhaust codes.
// `param_unsupported` means this upstream's model rejects a parameter another
// slot may accept (e.g. Gemini 3.6+ sampling params on a strict reseller), so
// the chain must continue instead of failing the caller.
const FALLBACK_KINDS: ReadonlySet<string> = new Set(['transport', 'rate_limit', 'model_not_available', 'insufficient_credits', 'param_unsupported', 'unknown']);

/**
 * Slot names we might see in the ranker output. Kept in one place so the
 * slot-cooldown MGET stays O(known-slots) instead of scanning Redis keys.
 * Extend when adding new named slots.
 */
const KNOWN_ROUTER_SLOTS = ['provider-primary', 'provider-secondary', 'provider-tertiary', 'provider-quaternary', 'openrouter'] as const;

/**
 * Pick the active ranker. Waterfall wins over presence-mode when both are
 * on; price-mode is the legacy default.
 *
 * Reads BOTH `config.aiRouter.mode` (env-driven, frozen at module load) AND
 * the mutable `config.aiRouter.presenceModeEnabled` flag. Tests mutate the
 * latter at runtime, and older prod deploys may still be on the legacy
 * `AI_ROUTER_PRESENCE_MODE` env var, so honoring both keeps everyone working.
 */
function pickRanker() {
  const mode = config.aiRouter.mode;
  if (mode === 'waterfall') return rankRoutersWaterfall;
  if (mode === 'presence' || config.aiRouter.presenceModeEnabled) return rankRoutersPresenceMode;
  return rankRoutersForModel;
}

/** True when every route for this model is a decision model (Jev etc.). */
function isDecisionsOnly(entry: { routers: Array<{ modality?: string }> }): boolean {
  return entry.routers.length > 0 && entry.routers.every(r => r.modality === 'decisions');
}

/**
 * Wraps acquireForEstimatedCost so that an InsufficientCreditsError also
 * emits a billing/denied audit event. The audit_events.app_id column is
 * NOT NULL, so we only record when the router was invoked from an app
 * context (gateway-level user calls without an app are skipped).
 */
export async function acquireWithAudit(
  ctx: RouteContext,
  reservedUsd: number,
  ttlSeconds: number,
  /**
   * Reserve-small only: the part of this call's charge (with markup) that is
   * certain before it runs — prompt tokens at the input rate. Admission
   * requires `balance - knownCostUsd >= floor`, so a large-context request
   * can't be admitted on a near-zero balance and settle dollars below it.
   * Pass 0 where nothing is known up front. Never held; the lease stays nominal.
   */
  knownCostUsd: number,
): Promise<ReturnType<typeof acquireForEstimatedCost>> {
  try {
    if (config.aiRouter.reserveSmallEnabled) {
      // reservedUsd (a padded worst case) is deliberately ignored: admission is
      // the credit floor plus the call's known cost, and the true cost is
      // charged at settle.
      return await acquireNominal(
        ctx.platformPool, ctx.userId, ctx.organizationId, ctx.region, ttlSeconds, knownCostUsd,
      );
    }
    return await acquireForEstimatedCost(
      ctx.platformPool, ctx.userId, ctx.organizationId, ctx.region, reservedUsd, ttlSeconds,
    );
  } catch (err) {
    if (err instanceof InsufficientCreditsError && ctx.appId) {
      try {
        await logAuditEvent(ctx.runtimePool, {
          appId: ctx.appId,
          category: 'billing',
          eventType: 'ai_insufficient_credits',
          action: 'denied',
          resourceType: 'ai_request',
          actorType: 'platform_user',
          actorId: ctx.userId,
          success: false,
          errorMessage: err.message,
          eventData: {
            floor_usd: err.floorUsd,
            balance_usd: err.balanceUsd,
            region: ctx.region,
            // auto_refill state is not in scope here; omitted to avoid
            // extra SELECTs in the hot reject path.
            auto_refill: { enabled: null, amount_usd: null },
          },
        });
      } catch (auditErr) {
        console.warn('audit: ai_insufficient_credits write failed', auditErr);
      }
    }
    throw err;
  }
}

/**
 * Non-fatal post-settle hook: reads the org's current credits balance
 * (monthly allowance + topup) and lets credits-email decide whether to
 * fire credits_low / credits_exhausted. Dedup-guarded inside
 * maybeSendCreditsEmail via columns on organizations (migration 113).
 *
 * Takes the org that was billed, not the calling user. The balance read here
 * must be the one the settle just drew down, and under per-org billing that is
 * `ctx.organizationId` — for a team-org request the caller's personal org has
 * a completely unrelated balance.
 */
export async function maybeFireCreditsEmail(pool: pg.Pool, organizationId: string): Promise<void> {
  try {
    const r = await pool.query<{ monthly_allowance_usd: string; credits_usd: string }>(
      `SELECT o.monthly_allowance_usd::text, o.credits_usd::text
         FROM organizations o
        WHERE o.id = $1`,
      [organizationId],
    );
    if (r.rows.length === 0) return;
    const postBalance = parseFloat(r.rows[0].monthly_allowance_usd ?? '0')
      + parseFloat(r.rows[0].credits_usd ?? '0');
    await maybeSendCreditsEmail({
      db: pool,
      organizationId,
      postBalance,
      sendBillingEmail: (to, template, data) =>
        sendBillingEmail(to, template as any, data),
      resetDate: null,
    });
  } catch (err) {
    console.warn('[router] credits-email: maybeSendCreditsEmail failed (non-fatal):', err);
  }
}

export interface RouteContext {
  platformPool: pg.Pool;
  runtimePool: pg.Pool;
  redis: Redis;
  adapters: Map<RouterName, RouterAdapter>;
  markupPct: number;
  markupSource: MarkupSource;
  appId: string | null;
  organizationId: string;
  userId: string;
  region: string;
  /**
   * Optional injection point for tests. When omitted, the router builds a
   * StickyBindings from `redis` lazily inside routeChatCompletion.
   */
  stickyBindings?: StickyBindings;
}

export interface RouteChatResult {
  status: number;
  stream?: ReadableStream<Uint8Array>;
  body?: unknown;
  chosen?: RouterName;
}

export class RouterError extends Error {
  constructor(
    public readonly code: 'MODEL_NOT_FOUND' | 'NO_ROUTERS_AVAILABLE' | 'ROUTER_FALLBACK_EXHAUSTED' | 'WRONG_MODALITY',
    public readonly statusCode: number,
    message: string,
    // Internal-only — router names and failure kinds. Never surface to clients;
    // used for logs/Sentry/metrics. Public responses must scrub this field.
    public readonly attempted?: string[]
  ) {
    super(message);
    this.name = 'RouterError';
  }
}

export async function routeChatCompletion(ctx: RouteContext, req: ChatCompletionRequest): Promise<RouteChatResult> {
  const t0 = Date.now();
  const canonicalId = req.model;
  const entry = await readCatalogEntry(ctx.redis, canonicalId);
  if (!entry) {
    throw new RouterError('MODEL_NOT_FOUND', 404, `Model not found: ${canonicalId}`);
  }
  if (isDecisionsOnly(entry)) {
    throw new RouterError('WRONG_MODALITY', 400, `Model ${canonicalId} is a decision model. Use /ai/decide instead.`);
  }
  const enabledStatuses = await readEnabledRouters(ctx.redis);
  const enabled = new Set<string>(enabledStatuses.filter(r => r.enabled).map(r => r.name));
  // Skip any slot currently in cooldown from a recent fallback-kind failure.
  // Fail-open on Redis errors so a cache blip can't wedge routing.
  const downSlots = await readDownSlots(ctx.redis, KNOWN_ROUTER_SLOTS);
  for (const s of downSlots) enabled.delete(s);
  const ranker = pickRanker();
  const ranked = ranker(entry, enabled);
  if (ranked.length === 0) {
    throw new RouterError('NO_ROUTERS_AVAILABLE', 502, 'Model is temporarily unavailable. Please try again or use a different model.');
  }

  const promptTokens = estimatePromptTokens(req.messages as any, canonicalId);
  const maxTokens = req.max_tokens ?? 4096;
  const worstUsd = estimateWorstCaseUsd(ranked[0], promptTokens, maxTokens);
  const reservedUsd = worstUsd * (1 + ctx.markupPct / 100);
  // Prompt cost is known before the call; completion cost is not.
  const knownCostUsd = estimateWorstCaseUsd(ranked[0], promptTokens, 0) * (1 + ctx.markupPct / 100);

  // A promo-covered call is paid for by a provider coupon, not the caller's
  // credits. Skip the lease entirely rather than leasing and refunding: a lease
  // admits on the org credit floor, so leasing first would 402 a zero-balance
  // user on a call they are not being charged for.
  //
  // Coverage is a property of the ROUTER that ends up serving the call, not of
  // the model: most coupon-eligible models are also carried by routers the
  // coupon does not pay for. Coverage therefore only holds while we are still
  // on a funded router — if the call falls back, `covered` is cleared and a
  // lease is taken before the unfunded upstream is contacted, so the caller is
  // billed normally. Without that, a fallback would hand out free inference we
  // pay for ourselves and book it against a coupon that is never charged.
  const fundedRouter = await promoFundedRouter(canonicalId);
  let covered = fundedRouter !== null && ranked.some((r) => r.name === fundedRouter);
  let lease = covered
    ? null
    : await acquireWithAudit(ctx, reservedUsd, leaseTtlSeconds(maxTokens), knownCostUsd);

  /**
   * Take a lease mid-flight when a covered call is about to leave its funded
   * router. Called BEFORE the unfunded upstream is contacted, so a caller with
   * no credits gets a 402 instead of a call we cannot bill for.
   */
  const dropCoverageAndLease = async (): Promise<void> => {
    covered = false;
    if (!lease) {
      lease = await acquireWithAudit(ctx, reservedUsd, leaseTtlSeconds(maxTokens), knownCostUsd);
    }
  };

  /**
   * Settle the lease, or record promo spend when there is no lease. Every
   * settlement site in this function goes through here so the two cases cannot
   * drift apart. `providerCostUsd` is the pre-markup cost — promo budgets are
   * denominated in what the provider charges us, not what we would have
   * charged the user.
   */
  const settleCall = async (chargedCreditsUsd: number, providerCostUsd: number): Promise<void> => {
    if (lease) {
      await settleAfterCall(ctx.platformPool, lease, chargedCreditsUsd);
      return;
    }
    if (covered && providerCostUsd > 0) await recordPromoSpend(canonicalId, providerCostUsd);
  };

  // ---- Sticky binding lookup ------------------------------------------------
  // Conversations pinned to a specific router via session_id (preferred) or a
  // prefix hash (when cache_control is present) stay on that router for the
  // TTL — preserves prompt-cache continuity across turns. On pinned-router
  // failure we delete the binding so the next turn re-picks fresh.
  const stickyBindings: StickyBindings = ctx.stickyBindings
    ?? createStickyBindingsFromRedis(ctx.redis as any);
  let bindingKey: string | null = null;
  let pinned: RouterName | null = null;
  if (req.session_id) {
    bindingKey = sessionKey(req.session_id);
    pinned = await stickyBindings.get(bindingKey);
  } else if (req.cache_control) {
    bindingKey = prefixKey(hashCacheablePrefix(req));
    pinned = await stickyBindings.get(bindingKey);
  }

  const stickyChoice = pickStickyRouter(ranked.map(r => r.name), pinned);
  const orderedCandidates = stickyChoice
    ? [
        ranked.find(r => r.name === stickyChoice)!,
        ...ranked.filter(r => r.name !== stickyChoice),
      ]
    : ranked;

  // Spend the coupon before our own money: a covered call tries the funded
  // router first, ahead of both price rank and any sticky pin. Losing prompt-
  // cache continuity for a turn is cheaper than paying for a call the coupon
  // would have covered, and the fallback order below is otherwise unchanged.
  const candidates = covered
    ? [
        ...orderedCandidates.filter(r => r.name === fundedRouter),
        ...orderedCandidates.filter(r => r.name !== fundedRouter),
      ]
    : orderedCandidates;

  const fallbackChain: string[] = [];
  // Strip params the canonical model itself ignores (Gemini 3.6+ sampling
  // controls) so a strict reseller cannot turn an otherwise-valid request into
  // a 400. Applies to every candidate: the canonical model is the same, and
  // the upstream ignores these fields anyway.
  const outboundReq = stripUnsupportedSamplingParams(
    req as unknown as Record<string, unknown>,
    canonicalId,
  ) as unknown as ChatCompletionRequest;
  let result: AdapterResult | null = null;
  let chosenRouter: RouterName | null = null;
  let lastError: unknown = null;
  // Distinguish "no upstream is healthy" (502) from "every upstream rejected
  // the same parameter" (a 400 the caller can act on).
  let attemptedFailures = 0;
  let sawNonParamFailure = false;

  for (const candidate of candidates) {
    const adapter = ctx.adapters.get(candidate.name);
    if (!adapter) {
      fallbackChain.push(`${candidate.name}:no_adapter`);
      continue;
    }
    if (covered && candidate.name !== fundedRouter) {
      // Ordered deliberately: acquire the lease first, so an InsufficientCredits
      // rejection surfaces before we spend money upstream.
      await dropCoverageAndLease();
    }
    try {
      const upstreamId = candidate.upstreamId ?? adapter.toUpstreamId(canonicalId);
      result = await adapter.chatCompletion(outboundReq, upstreamId);
      chosenRouter = candidate.name;
      // Write/refresh the sticky binding on success so subsequent turns in
      // the same session/prefix-context land back on this router for cache
      // continuity. Best-effort: a KV failure here must not fail the call.
      if (bindingKey && (req.session_id || req.cache_control)) {
        try {
          await stickyBindings.set(bindingKey, candidate.name, ttlSecondsFor(req));
        } catch (e) {
          console.warn('[router] sticky set failed:', e);
        }
      }
      break;
    } catch (err) {
      lastError = err;
      if (err instanceof AdapterError && FALLBACK_KINDS.has(err.kind)) {
        attemptedFailures += 1;
        if (err.kind !== 'param_unsupported') sawNonParamFailure = true;
        // Cool the slot down for a TTL window so subsequent fresh requests
        // don't keep re-attempting a known-degraded provider. Auth /
        // bad_request are caller-scoped (see COOLDOWN_TRIGGER_KINDS) and
        // must not cool the slot for other callers — filtered inside the
        // helper by the trigger set.
        if (COOLDOWN_TRIGGER_KINDS.has(err.kind)) {
          void markSlotDown(ctx.redis, candidate.name, config.aiRouter.slotCooldownSeconds);
        }
        // If the failing candidate was the sticky pin, drop the binding before
        // falling through so the next conversation turn re-picks fresh.
        if (candidate.name === pinned && bindingKey) {
          try { await stickyBindings.delete(bindingKey); } catch (e) { console.warn('[router] sticky delete failed:', e); }
          pinned = null;
        }
        fallbackChain.push(`${candidate.name}:${err.kind}`);
        continue;
      }
      // Non-fallback error (auth, bad_request) — release lease + rethrow.
      // Do NOT touch the sticky binding; the upstream wasn't a routing failure.
      await settleCall(0, 0);
      throw err;
    }
  }

  if (!result || !chosenRouter) {
    await settleCall(0, 0);
    // Every attempted upstream rejected the same parameter: no provider is
    // unhealthy, the request cannot be served as shaped. Surface the adapter's
    // 400 (mapped by the routes to an actionable message) rather than a 502.
    if (attemptedFailures > 0 && !sawNonParamFailure && lastError instanceof AdapterError) {
      throw lastError;
    }
    const err = new RouterError('ROUTER_FALLBACK_EXHAUSTED', 502, 'Model is temporarily unavailable. Please try again or use a different model.', fallbackChain);
    (err as any).cause = lastError;
    throw err;
  }

  // Streaming: wrap so we can parse usage after [DONE] and settle.
  if (result.stream) {
    const wrapped = wrapStreamForSettlement(result.stream, async (usage, providerCost) => {
      const cost = providerCost ?? estimateWorstCaseUsd(ranked[0], usage.promptTokens, usage.completionTokens, usage.cacheReadInputTokens ?? 0, usage.cacheCreationInputTokens ?? 0);
      const costSource = classifyCostSource(providerCost, ranked[0]);
      const chargedCredits = applyMarkup(cost, ctx.markupPct);
      await settleCall(chargedCredits, cost);
      maybeTriggerAutoRefill(
        { pool: ctx.platformPool, redis: ctx.redis },
        ctx.organizationId,
      ).catch((err) => console.error('[router] auto-refill check failed:', err));
      maybeFireCreditsEmail(ctx.platformPool, ctx.organizationId).catch((err) => console.error('[router] credits-email failed:', err));
      writeAiUsageRow(ctx.runtimePool, {
        modality: 'chat',
        appId: ctx.appId, organizationId: ctx.organizationId, userId: ctx.userId, model: canonicalId, router: chosenRouter!,
        promptTokens: usage.promptTokens, completionTokens: usage.completionTokens,
        totalTokens: usage.promptTokens + usage.completionTokens,
        providerCostUsd: cost, chargedCreditsUsd: covered ? 0 : chargedCredits,
        markupPct: ctx.markupPct, markupSource: ctx.markupSource, costSource, fallbackChain, leaseId: lease?.leaseId ?? null,
        keyType: 'platform', chargedToUser: !covered,
        cacheReadInputTokens: usage.cacheReadInputTokens ?? 0,
        cacheCreationInputTokens: usage.cacheCreationInputTokens ?? 0,
      }).catch(err => console.error('[router] usage-log write failed:', err));
      const t1 = Date.now();
      console.log(JSON.stringify({
        level: 'info',
        type: 'ai_router.call',
        app_id: ctx.appId,
        user_id: ctx.userId,
        canonical_model: canonicalId,
        chosen_router: chosenRouter,
        fallback_chain: fallbackChain,
        provider_cost_usd: cost,
        charged_credits_usd: covered ? 0 : chargedCredits,
        promo_covered: covered,
        markup_pct: ctx.markupPct,
        markup_source: ctx.markupSource,
        latency_ms: t1 - t0,
        status: result.status,
      }));
    }, result.costFetcher);
    return { status: result.status, stream: wrapped, chosen: chosenRouter };
  }

  // Non-streaming.
  const usage: AdapterUsage = result.usage ?? { promptTokens: 0, completionTokens: 0, totalCost: null };
  const providerCost = result.providerCostUsd
    ?? estimateWorstCaseUsd(ranked[0], usage.promptTokens, usage.completionTokens, usage.cache_read_input_tokens ?? 0, usage.cache_creation_input_tokens ?? 0);
  const costSource = classifyCostSource(result.providerCostUsd, ranked[0]);
  const chargedCredits = applyMarkup(providerCost, ctx.markupPct);

  await settleCall(chargedCredits, providerCost);
  maybeTriggerAutoRefill(
    { pool: ctx.platformPool, redis: ctx.redis },
    ctx.organizationId,
  ).catch((err) => console.error('[router] auto-refill check failed:', err));
  maybeFireCreditsEmail(ctx.platformPool, ctx.organizationId).catch((err) => console.error('[router] credits-email failed:', err));
  writeAiUsageRow(ctx.runtimePool, {
    modality: 'chat',
    appId: ctx.appId, organizationId: ctx.organizationId, userId: ctx.userId, model: canonicalId, router: chosenRouter,
    promptTokens: usage.promptTokens, completionTokens: usage.completionTokens,
    totalTokens: usage.promptTokens + usage.completionTokens,
    providerCostUsd: providerCost, chargedCreditsUsd: covered ? 0 : chargedCredits,
    markupPct: ctx.markupPct, markupSource: ctx.markupSource, costSource, fallbackChain, leaseId: lease?.leaseId ?? null,
    keyType: 'platform', chargedToUser: !covered,
    cacheReadInputTokens: usage.cache_read_input_tokens ?? 0,
    cacheCreationInputTokens: usage.cache_creation_input_tokens ?? 0,
  }).catch(err => console.error('[router] usage-log write failed:', err));
  const t1 = Date.now();
  console.log(JSON.stringify({
    level: 'info',
    type: 'ai_router.call',
    app_id: ctx.appId,
    user_id: ctx.userId,
    canonical_model: canonicalId,
    chosen_router: chosenRouter,
    fallback_chain: fallbackChain,
    provider_cost_usd: providerCost,
    charged_credits_usd: covered ? 0 : chargedCredits,
    promo_covered: covered,
    markup_pct: ctx.markupPct,
    markup_source: ctx.markupSource,
    latency_ms: t1 - t0,
    status: result.status,
  }));

  return { status: result.status, body: result.body, chosen: chosenRouter };
}

interface StreamUsage {
  promptTokens: number;
  completionTokens: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
}

export function wrapStreamForSettlement(
  upstream: ReadableStream<Uint8Array>,
  onComplete: (usage: StreamUsage, providerCostUsd: number | null) => Promise<void>,
  costFetcher?: () => Promise<number | null>,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  let promptTokens = 0, completionTokens = 0, providerCost: number | null = null;
  let cacheReadInputTokens = 0, cacheCreationInputTokens = 0;
  let lineBuffer = '';

  const settle = async () => {
    // Only invoke costFetcher when the in-stream usage events never carried a cost.
    if (providerCost === null && costFetcher) {
      try { providerCost = await costFetcher(); } catch (e) { console.error('[router] costFetcher:', e); }
    }
    try { await onComplete({ promptTokens, completionTokens, cacheReadInputTokens, cacheCreationInputTokens }, providerCost); }
    catch (e) { console.error('[router] stream settle:', e); }
  };

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const reader = upstream.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) { await settle(); controller.close(); return; }
          lineBuffer += decoder.decode(value, { stream: true });
          const parts = lineBuffer.split('\n');
          lineBuffer = parts.pop() ?? '';
          for (const line of parts) {
            if (!line.startsWith('data: ')) continue;
            const data = line.slice(6).trim();
            if (!data || data === '[DONE]') continue;
            try {
              const parsed = JSON.parse(data) as any;
              if (parsed.usage) {
                const u = parsed.usage;
                const details = u.prompt_tokens_details;
                const cacheRead = details?.cached_tokens ?? 0;
                const hasImaRouterFields =
                  typeof u.claude_cache_creation_5_m_tokens === 'number' ||
                  typeof u.claude_cache_creation_1_h_tokens === 'number';
                const cacheWrite5m = u.claude_cache_creation_5_m_tokens ?? 0;
                const cacheWrite1h = u.claude_cache_creation_1_h_tokens ?? 0;
                const cacheCreate = hasImaRouterFields
                  ? cacheWrite5m + cacheWrite1h
                  : (details?.cache_write_tokens ?? 0);
                const rawPromptTokens = u.prompt_tokens ?? 0;
                if (rawPromptTokens > 0) {
                  promptTokens = hasImaRouterFields ? rawPromptTokens + cacheRead : rawPromptTokens;
                }
                completionTokens = u.completion_tokens ?? completionTokens;
                cacheReadInputTokens = cacheRead;
                cacheCreationInputTokens = cacheCreate;
                const c = pickProviderCost(u);
                if (c !== null) providerCost = c;
              }
            } catch { /* ignore non-JSON */ }
          }
          controller.enqueue(value);
        }
      } catch (err) {
        controller.error(err);
        await settle();
      }
    },
  });
}

export async function routeEmbedding(ctx: RouteContext, req: EmbeddingRequest): Promise<{ status: number; body: unknown }> {
  const t0 = Date.now();
  const canonicalId = req.model;
  const entry = await readCatalogEntry(ctx.redis, canonicalId);
  if (!entry) throw new RouterError('MODEL_NOT_FOUND', 404, `Model not found: ${canonicalId}`);
  if (isDecisionsOnly(entry)) {
    throw new RouterError('WRONG_MODALITY', 400, `Model ${canonicalId} is a decision model. Use /ai/decide instead.`);
  }

  const enabledStatuses = await readEnabledRouters(ctx.redis);
  const enabled = new Set<string>(enabledStatuses.filter(r => r.enabled).map(r => r.name));
  // Skip any slot currently in cooldown from a recent fallback-kind failure.
  // Fail-open on Redis errors so a cache blip can't wedge routing.
  const downSlots = await readDownSlots(ctx.redis, KNOWN_ROUTER_SLOTS);
  for (const s of downSlots) enabled.delete(s);
  const ranker = pickRanker();
  const ranked = ranker(entry, enabled);
  if (ranked.length === 0) throw new RouterError('NO_ROUTERS_AVAILABLE', 502, 'Model is temporarily unavailable. Please try again or use a different model.');

  const inputText = Array.isArray(req.input) ? req.input.join(' ') : req.input;
  const promptTokens = estimatePromptTokens([{ role: 'user', content: inputText }], canonicalId);
  const worstUsd = (promptTokens / 1_000_000) * ranked[0].promptPricePerMtok;
  const reservedUsd = worstUsd * (1 + ctx.markupPct / 100);

  // Embeddings bill input tokens only, so the whole estimate is known cost.
  const lease = await acquireWithAudit(ctx, reservedUsd, 60, reservedUsd);

  const fallbackChain: string[] = [];
  let result: AdapterResult | null = null;
  let chosenRouter: RouterName | null = null;
  let lastError: unknown = null;

  for (const candidate of ranked) {
    const adapter = ctx.adapters.get(candidate.name);
    if (!adapter || !adapter.embedding) {
      fallbackChain.push(`${candidate.name}:no_embedding`);
      continue;
    }
    try {
      result = await adapter.embedding(req, candidate.upstreamId ?? adapter.toUpstreamId(canonicalId));
      chosenRouter = candidate.name;
      break;
    } catch (err) {
      lastError = err;
      if (err instanceof AdapterError && FALLBACK_KINDS.has(err.kind)) {
        if (COOLDOWN_TRIGGER_KINDS.has(err.kind)) {
          void markSlotDown(ctx.redis, candidate.name, config.aiRouter.slotCooldownSeconds);
        }
        fallbackChain.push(`${candidate.name}:${err.kind}`);
        continue;
      }
      await settleAfterCall(ctx.platformPool, lease, 0);
      throw err;
    }
  }

  if (!result || !chosenRouter) {
    await settleAfterCall(ctx.platformPool, lease, 0);
    const err = new RouterError('ROUTER_FALLBACK_EXHAUSTED', 502, 'Model is temporarily unavailable. Please try again or use a different model.', fallbackChain);
    (err as any).cause = lastError;
    throw err;
  }

  const usage: AdapterUsage = result.usage ?? { promptTokens: 0, completionTokens: 0, totalCost: null };
  const providerCost = result.providerCostUsd
    ?? estimateWorstCaseUsd(ranked[0], usage.promptTokens, 0, usage.cache_read_input_tokens ?? 0, usage.cache_creation_input_tokens ?? 0);
  const costSource = classifyCostSource(result.providerCostUsd, ranked[0]);
  const chargedCredits = applyMarkup(providerCost, ctx.markupPct);

  await settleAfterCall(ctx.platformPool, lease, chargedCredits);
  maybeTriggerAutoRefill(
    { pool: ctx.platformPool, redis: ctx.redis },
    ctx.organizationId,
  ).catch((err) => console.error('[router] auto-refill check failed:', err));
  maybeFireCreditsEmail(ctx.platformPool, ctx.organizationId).catch((err) => console.error('[router] credits-email failed:', err));
  writeAiUsageRow(ctx.runtimePool, {
    modality: 'embedding',
    appId: ctx.appId, organizationId: ctx.organizationId, userId: ctx.userId, model: canonicalId, router: chosenRouter,
    promptTokens: usage.promptTokens, completionTokens: 0,
    totalTokens: usage.promptTokens,
    providerCostUsd: providerCost, chargedCreditsUsd: chargedCredits,
    markupPct: ctx.markupPct, markupSource: ctx.markupSource, costSource, fallbackChain, leaseId: lease.leaseId,
    keyType: 'platform', chargedToUser: true,
    cacheReadInputTokens: usage.cache_read_input_tokens ?? 0,
    cacheCreationInputTokens: usage.cache_creation_input_tokens ?? 0,
  }).catch(err => console.error('[router] usage-log write failed:', err));
  const t1 = Date.now();
  console.log(JSON.stringify({
    level: 'info',
    type: 'ai_router.call',
    app_id: ctx.appId,
    user_id: ctx.userId,
    canonical_model: canonicalId,
    chosen_router: chosenRouter,
    fallback_chain: fallbackChain,
    provider_cost_usd: providerCost,
    charged_credits_usd: chargedCredits,
    markup_pct: ctx.markupPct,
    markup_source: ctx.markupSource,
    latency_ms: t1 - t0,
    status: result.status,
  }));

  return { status: result.status, body: result.body };
}

/**
 * Safety-net estimate for video generation used when no parseable
 * duration-based SKU exists in the model's raw_pricing (e.g. Seedance which
 * prices per video-token). Most calls instead use a per-model estimate
 * computed from `raw_pricing.pricing_skus` via `estimateVideoCostUsd`. $3.0
 * is intentionally generous to ensure the lease always covers worst-case
 * cost for unknown models; unused credit is refunded on settle.
 */
const VIDEO_DEFAULT_ESTIMATE_USD = 3.0;

/**
 * Legacy: video jobs may take several minutes. We hold the lease for 15
 * minutes; if the customer never polls back, the lease auto-expires per
 * credit_leases.expires_at — credits are returned to the user. TTL is a
 * money control here (it decides when a real reservation is refunded), so it
 * must not move on the flag-off path.
 *
 * Reserve-small: the reservation is nominal, so the TTL no longer protects
 * credits — it is row hygiene only. 2h matches the video sweeper's lookback
 * so a normal job never transits 'abandoned'.
 */
const VIDEO_LEASE_TTL_LEGACY_SECONDS = 15 * 60;
const VIDEO_LEASE_TTL_RESERVE_SMALL_SECONDS = 2 * 60 * 60;
function videoLeaseTtlSeconds(): number {
  return config.aiRouter.reserveSmallEnabled
    ? VIDEO_LEASE_TTL_RESERVE_SMALL_SECONDS
    : VIDEO_LEASE_TTL_LEGACY_SECONDS;
}

/**
 * Estimate the worst-case credit-cost (in USD, pre-markup) of a video job from
 * the catalog's raw pricing payload. Used to size the credit lease.
 *
 * Strategy: pick the MAXIMUM rate among all SKU keys containing
 * `duration_seconds` and multiply by the requested duration (default 10s if
 * unspecified — most providers cap there). Apply a 20% buffer. Fall back to
 * VIDEO_DEFAULT_ESTIMATE_USD when no parseable duration-based SKU exists
 * (e.g. Seedance which prices per video-token).
 *
 * Clamped to [$0.05, $9] so a bad SKU value can't lock up an absurd reservation.
 */
/**
 * Compute USD/sec for one router's rawPricing payload, given the request's
 * resolution + visual-input mode. Returns null when the router has no
 * usable per-second or duration-keyed pricing — so callers can skip and try
 * the next router.
 */
function ratePerSecondFromRouter(
  rawPricing: unknown,
  req: VideoGenerationRequest,
): number | null {
  const normalized = normalizedVideoSkuRate(rawPricing, req);
  if (normalized) return normalized.rateUsdPerSecond;
  const rp = rawPricing as
    | {
        pricing_skus?: Record<string, string>;
        unit?: string;
        variants?: Array<{ spec: string; pricePerSecond: number; visualInput?: boolean }>;
      }
    | null
    | undefined;

  // OpenRouter shape: pricing_skus with `duration_seconds_*` keys.
  // No resolution split is encoded — take max across keys (historical behavior).
  const skus = rp?.pricing_skus;
  if (skus && typeof skus === 'object') {
    const durationRates: number[] = [];
    for (const [key, val] of Object.entries(skus)) {
      if (!key.includes('duration_seconds')) continue;
      const rate = parseFloat(val);
      if (Number.isFinite(rate) && rate > 0) durationRates.push(rate);
    }
    if (durationRates.length > 0) return Math.max(...durationRates);
  }

  // Per-second variant shape: rawPricing.unit === 'second', variants[].
  // Variants may carry a `visualInput` flag for per-mode pricing. Filter
  // by resolution + mode for fair billing; fall back to max-rate when no
  // narrower match exists. Variants without the flag (legacy ImaRouter
  // snapshot) match any mode — they're treated as "rate applies to either".
  if (rp?.unit === 'second' && Array.isArray(rp.variants)) {
    const variants = rp.variants
      .filter(v => Number.isFinite(v.pricePerSecond) && v.pricePerSecond > 0);
    if (variants.length > 0) {
      const requestedRes = (req.resolution ?? '').toLowerCase();
      const isVisual = (req.input_images?.length ?? 0) > 0
                    || (req.input_references?.length ?? 0) > 0;

      // 1) Exact match on resolution AND visualInput (when flag present).
      let candidates = requestedRes
        ? variants.filter(v => v.spec.toLowerCase() === requestedRes
            && (v.visualInput === undefined || v.visualInput === isVisual))
        : [];
      // 2) Resolution-only match.
      if (candidates.length === 0 && requestedRes) {
        candidates = variants.filter(v => v.spec.toLowerCase() === requestedRes);
      }
      // 3) visualInput-only narrowing when no resolution given.
      if (candidates.length === 0 && !requestedRes) {
        candidates = variants.filter(v => v.visualInput === undefined || v.visualInput === isVisual);
      }
      // 4) Max across all.
      if (candidates.length === 0) candidates = variants;

      return Math.max(...candidates.map(v => v.pricePerSecond));
    }
  }

  return null;
}

/**
 * Lease-sizing buffer: pad the catalog estimate by this factor so the
 * reservation covers minor SKU drift between snapshot and upstream actuals.
 * Applied only at submit time; settle uses the un-buffered rate.
 */
const VIDEO_LEASE_BUFFER = 1.2;

function clampVideoCost(ratePerSecond: number, req: VideoGenerationRequest, withBuffer: boolean): number {
  const seconds = req.duration ?? 10;
  const raw = ratePerSecond * seconds * (withBuffer ? VIDEO_LEASE_BUFFER : 1);
  return Math.min(Math.max(raw, 0.05), 9); // clamp [$0.05, $9]
}

/**
 * Settle-time cost: rate x seconds, unclamped. The [$0.05, $9] bounds exist to
 * stop a bad SKU producing an absurd RESERVATION; applied to a CHARGE they
 * under-bill expensive jobs and over-bill cheap ones.
 */
function billedVideoCost(ratePerSecond: number, req: VideoGenerationRequest): number {
  const seconds = req.duration ?? 10;
  return Math.max(0, +(ratePerSecond * seconds).toFixed(6));
}

/**
 * Pick the rate-per-second to use, scanning all routers' rawPricing.
 * Returns null when no router has a parseable pricing shape.
 *
 * When `preferRouter` is provided, that router's pricing is tried first and
 * the scan is used as a FALLBACK when it has none — i.e. the result may be a
 * sibling router's rate. That is acceptable for sizing a reservation (which is
 * refunded) but NOT for producing a bill: billing a customer at a provider
 * that did not serve them is indefensible. The settle path only uses this
 * shape on the legacy (reserve-small off) branch, where it is preserved
 * verbatim for byte-compatibility; the reserve-small branch uses
 * `rateForServingRouter`, which never substitutes.
 *
 * When `preferRouter` is omitted, returns the MAX rate across all routers
 * (submit-time semantics — size the lease for any router the fallback chain
 * might land on).
 */
function resolveRateForRequest(
  entry: import('./catalog.js').CatalogEntry,
  req: VideoGenerationRequest,
  preferRouter: RouterName | undefined,
): number | null {
  if (preferRouter) {
    const r = entry.routers.find(x => x.name === preferRouter);
    const rate = r ? ratePerSecondFromRouter(r.rawPricing, req) : null;
    if (rate !== null) return rate;
    // Preferred router has no pricing — fall through to global scan.
  }
  let best: number | null = null;
  for (const router of entry.routers) {
    const rate = ratePerSecondFromRouter(router.rawPricing, req);
    if (rate !== null && (best === null || rate > best)) best = rate;
  }
  return best;
}

/** Hold multiplier over the client-visible payload estimate (see routeDecision). */
export const DECISION_HOLD_TOKEN_MULTIPLIER = 2;
/** Per-question hold allowance for the model's hidden prompt scaffolding. */
export const DECISION_HOLD_TOKENS_PER_QUESTION = 500;

export async function routeDecision(ctx: RouteContext, rawReq: DecisionRequest): Promise<{ status: number; body: unknown }> {
  const t0 = Date.now();
  // The Decisions API rejects a body without `state`, but ours documents it as
  // optional (questions can be self-contained). Default a missing one to {};
  // an explicit value — including "" or null — passes through untouched.
  const req: DecisionRequest = rawReq.state === undefined ? { ...rawReq, state: {} } : rawReq;
  const canonicalId = req.model;
  const entry = await readCatalogEntry(ctx.redis, canonicalId);
  if (!entry) throw new RouterError('MODEL_NOT_FOUND', 404, `Model not found: ${canonicalId}`);
  if (!entry.routers.some(r => r.modality === 'decisions')) {
    throw new RouterError('WRONG_MODALITY', 400, `Model ${canonicalId} is not a decision model. Use /chat/completions or /embeddings instead.`);
  }

  const enabledStatuses = await readEnabledRouters(ctx.redis);
  const enabled = new Set<string>(enabledStatuses.filter(r => r.enabled).map(r => r.name));
  const downSlots = await readDownSlots(ctx.redis, KNOWN_ROUTER_SLOTS);
  for (const s of downSlots) enabled.delete(s);
  const ranked = pickRanker()(entry, enabled);
  if (ranked.length === 0) throw new RouterError('NO_ROUTERS_AVAILABLE', 502, 'Model is temporarily unavailable. Please try again or use a different model.');

  // Pre-call estimate is ONLY for the credit hold; settlement uses reported usage.
  const estimatedTokens = estimatePromptTokens(
    [{ role: 'user', content: JSON.stringify({ state: req.state ?? null, questions: req.questions }) }],
    canonicalId,
  );
  // Pad the hold: decision models wrap each question in prompt scaffolding the
  // client never sees (observed 476 input tokens for one yes/no question over a
  // one-line state), and with reserve-small off settleLease clamps the charge to
  // the reservation — an unpadded hold would under-debit. Padding is hold-only;
  // the settlement fallback below still uses the unpadded estimate.
  const holdTokens = estimatedTokens * DECISION_HOLD_TOKEN_MULTIPLIER
    + DECISION_HOLD_TOKENS_PER_QUESTION * Object.keys(req.questions).length;
  const reservedUsd = (holdTokens / 1_000_000) * ranked[0].promptPricePerMtok * (1 + ctx.markupPct / 100);
  // Admission uses the unpadded estimate: the padding is hold-only.
  const knownCostUsd = (estimatedTokens / 1_000_000) * ranked[0].promptPricePerMtok * (1 + ctx.markupPct / 100);
  const lease = await acquireWithAudit(ctx, reservedUsd, 60, knownCostUsd);

  const fallbackChain: string[] = [];
  let result: AdapterResult | null = null;
  let chosenRouter: RouterName | null = null;
  let lastError: unknown = null;

  for (const candidate of ranked) {
    const adapter = ctx.adapters.get(candidate.name);
    if (!adapter || !adapter.decisions) {
      fallbackChain.push(`${candidate.name}:no_decisions`);
      continue;
    }
    try {
      result = await adapter.decisions(req, candidate.upstreamId ?? adapter.toUpstreamId(canonicalId));
      chosenRouter = candidate.name;
      break;
    } catch (err) {
      lastError = err;
      if (err instanceof AdapterError && FALLBACK_KINDS.has(err.kind)) {
        if (COOLDOWN_TRIGGER_KINDS.has(err.kind)) {
          void markSlotDown(ctx.redis, candidate.name, config.aiRouter.slotCooldownSeconds);
        }
        fallbackChain.push(`${candidate.name}:${err.kind}`);
        continue;
      }
      await settleAfterCall(ctx.platformPool, lease, 0);
      throw err;
    }
  }

  if (!result || !chosenRouter) {
    await settleAfterCall(ctx.platformPool, lease, 0);
    const err = new RouterError('ROUTER_FALLBACK_EXHAUSTED', 502, 'Model is temporarily unavailable. Please try again or use a different model.', fallbackChain);
    (err as any).cause = lastError;
    throw err;
  }

  // Billing order: upstream usage.cost -> reported input_tokens x catalog price -> estimate.
  // When upstream reports no cost, a missing or non-positive token count is "not reported": bill the estimate.
  const reportedTokens = result.usage?.promptTokens;
  const tokensReported = typeof reportedTokens === 'number' && reportedTokens > 0;
  const inputTokens = result.providerCostUsd == null && !tokensReported ? estimatedTokens : (reportedTokens ?? estimatedTokens);
  const outputTokens = result.usage?.completionTokens ?? 0;
  const providerCost = result.providerCostUsd ?? estimateWorstCaseUsd(ranked[0], inputTokens, 0, 0, 0);
  const costSource = classifyCostSource(result.providerCostUsd, ranked[0]);
  const chargedCredits = applyMarkup(providerCost, ctx.markupPct);

  await settleAfterCall(ctx.platformPool, lease, chargedCredits);
  maybeTriggerAutoRefill({ pool: ctx.platformPool, redis: ctx.redis }, ctx.organizationId)
    .catch((err) => console.error('[router] auto-refill check failed:', err));
  maybeFireCreditsEmail(ctx.platformPool, ctx.organizationId).catch((err) => console.error('[router] credits-email failed:', err));
  writeAiUsageRow(ctx.runtimePool, {
    appId: ctx.appId, organizationId: ctx.organizationId, userId: ctx.userId, model: canonicalId, router: chosenRouter,
    promptTokens: inputTokens, completionTokens: outputTokens, totalTokens: inputTokens + outputTokens,
    providerCostUsd: providerCost, chargedCreditsUsd: chargedCredits,
    markupPct: ctx.markupPct, markupSource: ctx.markupSource, costSource, fallbackChain, leaseId: lease.leaseId,
    keyType: 'platform', chargedToUser: true, modality: 'decisions',
  }).catch(err => console.error('[router] usage-log write failed:', err));
  console.log(JSON.stringify({
    level: 'info', type: 'ai_router.call', modality: 'decisions',
    app_id: ctx.appId, user_id: ctx.userId, canonical_model: canonicalId, chosen_router: chosenRouter,
    fallback_chain: fallbackChain, provider_cost_usd: providerCost, charged_credits_usd: chargedCredits,
    markup_pct: ctx.markupPct, markup_source: ctx.markupSource, latency_ms: Date.now() - t0, status: result.status,
  }));

  // Pass-through body; only usage.cost is replaced with what we charged.
  let body = result.body;
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const b = body as Record<string, unknown>;
    if (b.usage && typeof b.usage === 'object') {
      body = { ...b, usage: { ...(b.usage as Record<string, unknown>), cost: chargedCredits } };
    }
  }
  return { status: result.status, body };
}

/**
 * Estimate worst-case USD cost for a video request — used at submit time
 * to size the credit lease. Pads the rate by VIDEO_LEASE_BUFFER (1.2×) so
 * the reservation covers minor pricing drift; unused credit refunds on settle.
 *
 * Scans all routers' rawPricing and returns the MAX. Falls back to
 * VIDEO_DEFAULT_ESTIMATE_USD ($3) only when no router has parseable pricing.
 */
export function estimateVideoCostUsd(
  entry: import('./catalog.js').CatalogEntry,
  req: VideoGenerationRequest,
): number {
  const rate = resolveRateForRequest(entry, req, undefined);
  if (rate !== null) return clampVideoCost(rate, req, /*withBuffer*/ true);
  return VIDEO_DEFAULT_ESTIMATE_USD;
}

/**
 * Settle-time rate for exactly the router that served the request. Unlike
 * resolveRateForRequest, this never substitutes another router's pricing —
 * billing a customer at a provider that did not serve them is indefensible.
 */
function rateForServingRouter(
  entry: import('./catalog.js').CatalogEntry,
  req: VideoGenerationRequest,
  router: RouterName,
): number | null {
  const r = entry.routers.find(x => x.name === router);
  return r ? ratePerSecondFromRouter(r.rawPricing, req) : null;
}

/**
 * Compute settled billing cost for a completed video job — used at poll
 * time when the upstream's `providerCostUsd` is unavailable.
 *
 * `allowOverdraft` selects the pricing regime and defaults to the
 * reserve-small flag, so with AI_RESERVE_SMALL_ENABLED unset this function is
 * byte-equivalent to its pre-branch form. Tests pass it explicitly.
 *
 *   false (legacy): rate resolved with sibling fallback, cost clamped to
 *     [$0.05, $9] and un-buffered. Exactly the pre-reserve-small behaviour —
 *     it must stay, because a legacy job reserved a clamped amount and the
 *     legacy settle path cannot debit beyond that reservation anyway.
 *
 *   true (reserve-small): pinned strictly to the router that served the
 *     request (never a sibling's rate) and unclamped — the clamp exists to
 *     stop a bad SKU producing an absurd RESERVATION; applied to a CHARGE it
 *     under-bills expensive jobs and over-bills cheap ones.
 *
 * Returns null when no rate is resolvable; the caller treats null as "no cost
 * signal" and settles $0.
 */
export function billedVideoCostUsd(
  entry: import('./catalog.js').CatalogEntry,
  req: VideoGenerationRequest,
  chosenRouter: RouterName,
  allowOverdraft: boolean = config.aiRouter.reserveSmallEnabled,
): number | null {
  if (!allowOverdraft) {
    const legacyRate = resolveRateForRequest(entry, req, chosenRouter);
    return legacyRate !== null ? clampVideoCost(legacyRate, req, /*withBuffer*/ false) : null;
  }
  const rate = rateForServingRouter(entry, req, chosenRouter);
  if (rate === null) {
    // Caller (routes/ai-videos.ts) only reaches here when the upstream did
    // not report providerCostUsd, so a null result here means the job is
    // about to be settled for $0 with no cost signal at all. That's a
    // silent revenue loss unless someone is watching for it.
    console.warn('[billing] uncosted_job', JSON.stringify({
      event: 'billing.uncosted_job', model: req.model, router: chosenRouter,
    }));
    return null;
  }
  return billedVideoCost(rate, req);
}

/**
 * Pick the price-per-image for one router's rawPricing payload, given the
 * request's `size`/`aspect_ratio`. Returns null when the router has no
 * usable variant-shaped pricing — mirrors `ratePerSecondFromRouter` for video.
 */
function pricePerImageFromRouter(
  rawPricing: unknown,
  req: ImageGenerationRequest,
): number | null {
  const rp = rawPricing as
    | { variants?: Array<{ spec: string; pricePerImage: number }> }
    | null
    | undefined;
  const variants = (rp?.variants ?? []).filter(
    v => Number.isFinite(v.pricePerImage) && v.pricePerImage > 0,
  );
  if (variants.length === 0) return null;
  const requestedSize = req.size ?? req.aspect_ratio ?? '';
  const matched = requestedSize
    ? variants.find(v => v.spec === requestedSize)
    : undefined;
  const perImage = matched?.pricePerImage ?? Math.max(...variants.map(v => v.pricePerImage));
  return perImage;
}

/**
 * Scan rawPricing across routers for a per-image rate. `preferRouter` tries
 * that router's pricing FIRST but falls back to the cross-router scan when it
 * has none — so the result may be a sibling's rate. Fine for sizing a
 * reservation; wrong for producing a bill. Only the legacy (reserve-small off)
 * settle branch uses this shape, and only to stay byte-compatible with
 * pre-branch behaviour; the reserve-small branch uses
 * `rateForServingImageRouter`, which never substitutes.
 *
 * Omitted, returns the MAX across all routers (submit-time semantics — cover
 * any router the fallback chain might land on).
 */
function resolveImageRateForRequest(
  entry: import('./catalog.js').CatalogEntry,
  req: ImageGenerationRequest,
  preferRouter: RouterName | undefined,
): number | null {
  if (preferRouter) {
    const r = entry.routers.find(x => x.name === preferRouter);
    const rate = r ? pricePerImageFromRouter(r.rawPricing, req) : null;
    if (rate !== null) return rate;
    // Preferred router has no pricing — fall through to global scan.
  }
  let best: number | null = null;
  for (const router of entry.routers) {
    const rate = pricePerImageFromRouter(router.rawPricing, req);
    if (rate !== null && (best === null || rate > best)) best = rate;
  }
  return best;
}

/**
 * Settle-time rate for exactly the router that served the request. Unlike
 * resolveImageRateForRequest, this never substitutes another router's
 * pricing — billing a customer at a provider that did not serve them is
 * indefensible. Mirrors `rateForServingRouter` for video.
 */
function rateForServingImageRouter(
  entry: import('./catalog.js').CatalogEntry,
  req: ImageGenerationRequest,
  router: RouterName,
): number | null {
  const r = entry.routers.find(x => x.name === router);
  return r ? pricePerImageFromRouter(r.rawPricing, req) : null;
}

/**
 * Lease-time cost estimate for an image request. Selects the highest-priced
 * variant that could apply given `size`/`aspect_ratio` — so the lease is
 * always a covering upper bound. Settle path uses the actual amount_usd from
 * upstream (via ImageSubmitResult.providerCostUsd or pollImage's providerCostUsd),
 * with `billedImageCostUsd` as the catalog fallback when upstream is silent.
 *
 * Returns 0 (not a nonzero default) when no router has parseable variant
 * pricing — unlike video there is no cross-model default; callers that need
 * a floor should clamp themselves.
 */
export function estimateImageCostUsd(
  entry: import('./catalog.js').CatalogEntry,
  req: ImageGenerationRequest,
): number {
  const perImage = resolveImageRateForRequest(entry, req, undefined);
  if (perImage === null) return 0;
  const n = req.n ?? 1;
  return perImage * n;
}

/**
 * Compute settled billing cost for a completed image job — used when the
 * upstream's `providerCostUsd` is unavailable.
 *
 * `allowOverdraft` selects the pricing regime and defaults to the
 * reserve-small flag, so with AI_RESERVE_SMALL_ENABLED unset this function is
 * byte-equivalent to its pre-branch form. Tests pass it explicitly.
 *
 *   false (legacy): rate resolved with sibling fallback (may bill at a router
 *     that did not serve the request). Preserved verbatim — under the legacy
 *     settle path the charge is clamped to the reservation regardless.
 *
 *   true (reserve-small): pinned strictly to the router that served the
 *     request; a sibling's rate is never substituted.
 *
 * Returns null when no rate is resolvable; the caller (routes/ai-images.ts)
 * treats null as "unknown, use $0 as guard" (mirrors billedVideoCostUsd).
 */
export function billedImageCostUsd(
  entry: import('./catalog.js').CatalogEntry,
  req: ImageGenerationRequest,
  chosenRouter: RouterName,
  allowOverdraft: boolean = config.aiRouter.reserveSmallEnabled,
): number | null {
  if (!allowOverdraft) {
    const legacyPerImage = resolveImageRateForRequest(entry, req, chosenRouter);
    if (legacyPerImage === null) return null;
    return legacyPerImage * (req.n ?? 1);
  }
  const perImage = rateForServingImageRouter(entry, req, chosenRouter);
  if (perImage === null) {
    // Caller (routes/ai-images.ts) only reaches here when the upstream did
    // not report providerCostUsd, so a null result here means the job is
    // about to be settled for $0 with no cost signal at all. That's a
    // silent revenue loss unless someone is watching for it.
    console.warn('[billing] uncosted_image_job', JSON.stringify({
      event: 'billing.uncosted_image_job', model: req.model, router: chosenRouter,
    }));
    return null;
  }
  const n = req.n ?? 1;
  return perImage * n;
}

export interface RouteVideoSubmitResult {
  upstreamJobId: string;
  pollingUrl: string;
  chosenRouter: RouterName;
  leaseId: string;
  estimatedCostUsd: number;
}

export async function routeVideoSubmit(
  ctx: RouteContext,
  req: VideoGenerationRequest,
): Promise<RouteVideoSubmitResult> {
  const canonicalId = req.model;
  const entry = await readCatalogEntry(ctx.redis, canonicalId);
  if (!entry) throw new RouterError('MODEL_NOT_FOUND', 404, `Model not found: ${canonicalId}`);
  if (!entry.routers.some(r => r.modality === 'video')) {
    throw new RouterError('WRONG_MODALITY', 400, `Model ${canonicalId} is not a video model. Use /chat/completions instead.`);
  }

  const enabledStatuses = await readEnabledRouters(ctx.redis);
  const enabled = new Set<string>(enabledStatuses.filter(r => r.enabled).map(r => r.name));
  // Skip any slot currently in cooldown from a recent fallback-kind failure.
  // Fail-open on Redis errors so a cache blip can't wedge routing.
  const downSlots = await readDownSlots(ctx.redis, KNOWN_ROUTER_SLOTS);
  for (const s of downSlots) enabled.delete(s);
  const ranker = pickRanker();
  const ranked = ranker(entry, enabled);
  if (ranked.length === 0) {
    throw new RouterError('NO_ROUTERS_AVAILABLE', 502, 'Model is temporarily unavailable. Please try again or use a different model.');
  }

  const estimatedUsd = estimateVideoCostUsd(entry, req);
  const reservedUsd = estimatedUsd * (1 + ctx.markupPct / 100);
  // Video estimates are padded upper bounds (default $3 for unknown SKUs), not
  // known cost, so admission stays on the bare floor here.
  const lease = await acquireWithAudit(ctx, reservedUsd, videoLeaseTtlSeconds(), 0);

  const fallbackChain: string[] = [];
  let submitted: { result: VideoSubmitResult; router: RouterName } | null = null;
  let lastError: unknown = null;

  for (const candidate of ranked) {
    const adapter = ctx.adapters.get(candidate.name);
    if (!adapter?.submitVideo) {
      fallbackChain.push(`${candidate.name}:no_video_adapter`);
      continue;
    }
    try {
      const result = await adapter.submitVideo(req, candidate.upstreamId ?? adapter.toUpstreamId(canonicalId));
      submitted = { result, router: candidate.name };
      break;
    } catch (err) {
      lastError = err;
      if (err instanceof AdapterError && FALLBACK_KINDS.has(err.kind)) {
        if (COOLDOWN_TRIGGER_KINDS.has(err.kind)) {
          void markSlotDown(ctx.redis, candidate.name, config.aiRouter.slotCooldownSeconds);
        }
        fallbackChain.push(`${candidate.name}:${err.kind}`);
        continue;
      }
      await settleAfterCall(ctx.platformPool, lease, 0);
      throw err;
    }
  }

  if (!submitted) {
    await settleAfterCall(ctx.platformPool, lease, 0);
    const err = new RouterError('ROUTER_FALLBACK_EXHAUSTED', 502, 'Model is temporarily unavailable. Please try again or use a different model.', fallbackChain);
    (err as any).cause = lastError;
    throw err;
  }

  return {
    upstreamJobId: submitted.result.upstreamJobId,
    pollingUrl: submitted.result.pollingUrl,
    chosenRouter: submitted.router,
    leaseId: lease.leaseId,
    estimatedCostUsd: estimatedUsd,
  };
}

export async function routeVideoPoll(
  ctx: RouteContext,
  router: RouterName,
  pollingUrl: string,
): Promise<VideoPollResult> {
  const adapter = ctx.adapters.get(router);
  if (!adapter?.pollVideo) {
    throw new RouterError('NO_ROUTERS_AVAILABLE', 502, 'Provider for this job is no longer available.');
  }
  return adapter.pollVideo(pollingUrl);
}

/**
 * Called by the route handler when a job first observes a terminal status.
 * Settles the lease against actual provider cost and writes the usage row.
 *
 * NOT idempotent — call exactly once per terminal poll. The caller (the route
 * handler in routes/ai-videos.ts) is responsible for gating this on the
 * atomic terminal-state transition in video-jobs.ts.
 */
export async function settleVideoJob(
  ctx: RouteContext,
  args: {
    leaseId: string;
    chosenRouter: RouterName;
    canonicalModel: string;
    providerCostUsd: number;
    /** Whether providerCostUsd came from the upstream or from our own rate card. */
    costSource: CostSource;
    fallbackChain?: string[];
  },
): Promise<{ chargedCreditsUsd: number; providerCostUsd: number }> {
  const chargedCredits = applyMarkup(args.providerCostUsd, ctx.markupPct);
  // settleAfterCall only reads handle.leaseId; the other LeaseHandle fields are
  // not consulted, so a synthetic handle is safe here.
  await settleAfterCall(
    ctx.platformPool,
    { leaseId: args.leaseId, amountGrantedUsd: 0, expiresAt: new Date() },
    chargedCredits,
  );
  maybeTriggerAutoRefill(
    { pool: ctx.platformPool, redis: ctx.redis },
    ctx.organizationId,
  ).catch((err) => console.error('[router] auto-refill check failed:', err));
  maybeFireCreditsEmail(ctx.platformPool, ctx.organizationId).catch(
    (err) => console.error('[router] credits-email failed:', err),
  );
  writeAiUsageRow(ctx.runtimePool, {
    modality: 'video',
    appId: ctx.appId, organizationId: ctx.organizationId, userId: ctx.userId, model: args.canonicalModel, router: args.chosenRouter,
    promptTokens: 0, completionTokens: 0, totalTokens: 0,
    providerCostUsd: args.providerCostUsd, chargedCreditsUsd: chargedCredits,
    markupPct: ctx.markupPct, markupSource: ctx.markupSource, costSource: args.costSource, fallbackChain: args.fallbackChain ?? [], leaseId: args.leaseId,
    keyType: 'platform', chargedToUser: true,
  }).catch(err => console.error('[router] usage-log write failed:', err));
  console.log(JSON.stringify({
    level: 'info',
    type: 'ai_router.call',
    app_id: ctx.appId,
    user_id: ctx.userId,
    canonical_model: args.canonicalModel,
    chosen_router: args.chosenRouter,
    fallback_chain: args.fallbackChain ?? [],
    provider_cost_usd: args.providerCostUsd,
    charged_credits_usd: chargedCredits,
    markup_pct: ctx.markupPct,
    markup_source: ctx.markupSource,
    modality: 'video',
  }));
  return { chargedCreditsUsd: chargedCredits, providerCostUsd: args.providerCostUsd };
}

/**
 * Images typically finish in seconds, but OpenRouter's synchronous path
 * returns terminal state on submit — so the lease only needs to outlive a
 * background poll cycle for the (rarer) async providers.
 *
 * Legacy: 15 minutes, matching the video lease TTL — a money control, since it
 * decides when a real reservation is refunded. Reserve-small: the reservation
 * is nominal so the TTL is row hygiene only; 2h matches video.
 */
const IMAGE_LEASE_TTL_LEGACY_SECONDS = 15 * 60;
const IMAGE_LEASE_TTL_RESERVE_SMALL_SECONDS = 2 * 60 * 60;
function imageLeaseTtlSeconds(): number {
  return config.aiRouter.reserveSmallEnabled
    ? IMAGE_LEASE_TTL_RESERVE_SMALL_SECONDS
    : IMAGE_LEASE_TTL_LEGACY_SECONDS;
}

export interface RouteImageSubmitResult {
  chosenRouter: RouterName;
  upstreamJobId: string;
  pollingUrl: string;
  leaseId: string;
  estimatedCostUsd: number;
  terminalInline: null | {
    status: 'completed' | 'failed';
    unsignedUrls?: string[];
    contentType?: string;
    providerCostUsd?: number;
    error?: string;
  };
}

export async function routeImageSubmit(
  ctx: RouteContext,
  req: ImageGenerationRequest,
): Promise<RouteImageSubmitResult> {
  const canonicalId = req.model;
  const entry = await readCatalogEntry(ctx.redis, canonicalId);
  if (!entry) throw new RouterError('MODEL_NOT_FOUND', 404, `Model not found: ${canonicalId}`);
  if (!entry.routers.some(r => r.modality === 'image')) {
    throw new RouterError('WRONG_MODALITY', 400, `Model ${canonicalId} is not an image model. Use /chat/completions instead.`);
  }

  const enabledStatuses = await readEnabledRouters(ctx.redis);
  const enabled = new Set<string>(enabledStatuses.filter(r => r.enabled).map(r => r.name));
  // Skip any slot currently in cooldown from a recent fallback-kind failure.
  // Fail-open on Redis errors so a cache blip can't wedge routing.
  const downSlots = await readDownSlots(ctx.redis, KNOWN_ROUTER_SLOTS);
  for (const s of downSlots) enabled.delete(s);
  const ranker = pickRanker();
  const ranked = ranker(entry, enabled);
  if (ranked.length === 0) {
    throw new RouterError('NO_ROUTERS_AVAILABLE', 502, 'Model is temporarily unavailable. Please try again or use a different model.');
  }

  const estimatedCostUsd = estimateImageCostUsd(entry, req);
  const reservedUsd = estimatedCostUsd * (1 + ctx.markupPct / 100);
  // Image estimates are the highest-priced variant (an upper bound), so
  // admission stays on the bare floor here.
  const lease = await acquireWithAudit(ctx, reservedUsd, imageLeaseTtlSeconds(), 0);

  const fallbackChain: string[] = [];
  let submitted: { result: ImageSubmitResult; router: RouterName } | null = null;
  let lastError: unknown = null;

  for (const candidate of ranked) {
    const adapter = ctx.adapters.get(candidate.name);
    if (!adapter?.submitImage || adapter.getSupportedImageParams?.(canonicalId) == null) {
      fallbackChain.push(`${candidate.name}:no_image_adapter`);
      continue;
    }
    try {
      const result = await adapter.submitImage(req, candidate.upstreamId ?? adapter.toUpstreamId(canonicalId));
      submitted = { result, router: candidate.name };
      break;
    } catch (err) {
      lastError = err;
      if (err instanceof AdapterError && FALLBACK_KINDS.has(err.kind)) {
        if (COOLDOWN_TRIGGER_KINDS.has(err.kind)) {
          void markSlotDown(ctx.redis, candidate.name, config.aiRouter.slotCooldownSeconds);
        }
        fallbackChain.push(`${candidate.name}:${err.kind}`);
        continue;
      }
      await settleAfterCall(ctx.platformPool, lease, 0);
      throw err;
    }
  }

  if (!submitted) {
    await settleAfterCall(ctx.platformPool, lease, 0);
    const err = new RouterError('ROUTER_FALLBACK_EXHAUSTED', 502, 'Model is temporarily unavailable. Please try again or use a different model.', fallbackChain);
    (err as any).cause = lastError;
    throw err;
  }

  // Sync-inline path (OpenRouter): upstream returned terminal state on submit.
  // Route caller settles the row inline and skips polling.
  const isTerminal = submitted.result.status === 'completed' || submitted.result.status === 'failed';

  return {
    chosenRouter: submitted.router,
    upstreamJobId: submitted.result.upstreamJobId,
    pollingUrl: submitted.result.pollingUrl,
    leaseId: lease.leaseId,
    estimatedCostUsd,
    terminalInline: isTerminal ? {
      status: submitted.result.status as 'completed' | 'failed',
      unsignedUrls: submitted.result.unsignedUrls,
      contentType: submitted.result.contentType,
      providerCostUsd: submitted.result.providerCostUsd,
      error: submitted.result.error,
    } : null,
  };
}

export async function routeImagePoll(
  ctx: RouteContext,
  chosenRouter: RouterName,
  pollingUrl: string,
): Promise<ImagePollResult> {
  const adapter = ctx.adapters.get(chosenRouter);
  if (!adapter?.pollImage) {
    throw new RouterError('NO_ROUTERS_AVAILABLE', 502, 'Provider for this job is no longer available.');
  }
  return adapter.pollImage(pollingUrl);
}

/**
 * Called by the route handler when a job first observes a terminal status.
 * Settles the lease against actual provider cost and writes the usage row.
 *
 * NOT idempotent — call exactly once per terminal poll (or once inline for
 * the sync-submit OpenRouter path). The caller is responsible for gating
 * this on the atomic terminal-state transition in image-jobs.ts.
 */
export async function settleImageJob(
  ctx: RouteContext,
  args: {
    leaseId: string;
    chosenRouter: RouterName;
    canonicalModel: string;
    providerCostUsd: number;
    /** Whether providerCostUsd came from the upstream or from our own rate card. */
    costSource: CostSource;
    fallbackChain?: string[];
  },
): Promise<{ chargedCreditsUsd: number; providerCostUsd: number }> {
  const chargedCredits = applyMarkup(args.providerCostUsd, ctx.markupPct);
  // settleAfterCall only reads handle.leaseId; the other LeaseHandle fields are
  // not consulted, so a synthetic handle is safe here.
  await settleAfterCall(
    ctx.platformPool,
    { leaseId: args.leaseId, amountGrantedUsd: 0, expiresAt: new Date() },
    chargedCredits,
  );
  maybeTriggerAutoRefill(
    { pool: ctx.platformPool, redis: ctx.redis },
    ctx.organizationId,
  ).catch((err) => console.error('[router] auto-refill check failed:', err));
  maybeFireCreditsEmail(ctx.platformPool, ctx.organizationId).catch(
    (err) => console.error('[router] credits-email failed:', err),
  );
  writeAiUsageRow(ctx.runtimePool, {
    modality: 'image',
    appId: ctx.appId, organizationId: ctx.organizationId, userId: ctx.userId, model: args.canonicalModel, router: args.chosenRouter,
    promptTokens: 0, completionTokens: 0, totalTokens: 0,
    providerCostUsd: args.providerCostUsd, chargedCreditsUsd: chargedCredits,
    markupPct: ctx.markupPct, markupSource: ctx.markupSource, costSource: args.costSource, fallbackChain: args.fallbackChain ?? [], leaseId: args.leaseId,
    keyType: 'platform', chargedToUser: true,
  }).catch(err => console.error('[router] usage-log write failed:', err));
  console.log(JSON.stringify({
    level: 'info',
    type: 'ai_router.call',
    app_id: ctx.appId,
    user_id: ctx.userId,
    canonical_model: args.canonicalModel,
    chosen_router: args.chosenRouter,
    fallback_chain: args.fallbackChain ?? [],
    provider_cost_usd: args.providerCostUsd,
    charged_credits_usd: chargedCredits,
    markup_pct: ctx.markupPct,
    markup_source: ctx.markupSource,
    modality: 'image',
  }));
  return { chargedCreditsUsd: chargedCredits, providerCostUsd: args.providerCostUsd };
}

export { InsufficientCreditsError } from './billing-gate.js';
