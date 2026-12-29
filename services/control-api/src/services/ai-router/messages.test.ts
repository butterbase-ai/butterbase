import { describe, it, expect, vi } from 'vitest';
import { routeMessages } from './messages.js';

vi.mock('./router.js', async (orig) => {
  const real = await orig<typeof import('./router.js')>();
  return { ...real, routeChatCompletion: vi.fn() };
});
const { routeChatCompletion } = await import('./router.js');

vi.mock('./catalog.js', () => ({ readCatalogEntry: vi.fn() }));
vi.mock('./select.js', () => ({
  rankRoutersForModel: vi.fn(),
  estimateWorstCaseUsd: vi.fn().mockReturnValue(0.001),
}));
vi.mock('./tokenizer.js', () => ({ estimatePromptTokens: vi.fn().mockReturnValue(10) }));
vi.mock('./billing-gate.js', () => ({
  acquireForEstimatedCost: vi.fn().mockResolvedValue({ leaseId: 'lease-1', amountGrantedUsd: 0.01, expiresAt: new Date() }),
  settleAfterCall: vi.fn().mockResolvedValue({ refundedUsd: 0 }),
  leaseTtlSeconds: vi.fn().mockReturnValue(60),
}));
vi.mock('./usage-log.js', () => ({ writeAiUsageRow: vi.fn().mockResolvedValue(undefined) }));
vi.mock('./markup.js', () => ({ applyMarkup: vi.fn().mockImplementation((cost: number, pct: number) => cost * (1 + pct / 100)) }));
vi.mock('../auto-refill-service.js', () => ({ maybeTriggerAutoRefill: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../credits-email.js', () => ({ maybySendCreditsEmail: vi.fn().mockResolvedValue(undefined) }));

const { readCatalogEntry } = await import('./catalog.js');
const { rankRoutersForModel } = await import('./select.js');

describe('routeMessages (non-streaming, translated)', () => {
  it('translates request, calls routeChatCompletion, translates response', async () => {
    (routeChatCompletion as any).mockResolvedValue({
      status: 200, chosen: 'openrouter',
      body: { id: 'cc_x', choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 2, completion_tokens: 1 } },
    });
    const result = await routeMessages(
      { adapters: new Map([['openrouter', { name: 'openrouter', capabilities: { supportsNativeMessages: () => false } } as any]]) } as any,
      { model: 'anthropic/claude-3.5-sonnet', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] },
      {},
    );
    expect(result.status).toBe(200);
    expect((result.body as any).type).toBe('message');
    expect((result.body as any).content[0]).toEqual({ type: 'text', text: 'hi' });
  });
});

describe('routeMessages (native passthrough)', () => {
  it('calls adapter.nativeMessages and forwards body', async () => {
    vi.mocked(readCatalogEntry).mockResolvedValue({
      canonicalId: 'anthropic/claude-opus-4.8',
      routers: [{ name: 'provider-secondary', upstreamId: 'anthropic.claude-opus-4-8', promptPricePerMtok: 3, completionPricePerMtok: 15, contextLength: 200000 }],
    } as any);
    vi.mocked(rankRoutersForModel).mockReturnValue([{ name: 'provider-secondary', upstreamId: 'anthropic.claude-opus-4-8', promptPricePerMtok: 3, completionPricePerMtok: 15, contextLength: 200000 }] as any);

    const native = vi.fn().mockResolvedValue({
      status: 200,
      body: { id: 'msg_1', type: 'message', role: 'assistant', model: 'anthropic/claude-opus-4.8',
              content: [{ type: 'text', text: 'native hi' }], stop_reason: 'end_turn',
              usage: { input_tokens: 3, output_tokens: 2 } },
      usage: { promptTokens: 3, completionTokens: 2, totalCost: null },
      providerCostUsd: null,
    });
    const adapters = new Map<string, any>([
      ['provider-secondary', {
        name: 'provider-secondary',
        capabilities: { supportsNativeMessages: (id: string) => id.startsWith('anthropic/') },
        toUpstreamId: (id: string) => id, nativeMessages: native,
      }],
    ]);

    const result = await routeMessages(
      {
        adapters, redis: {} as any,
        platformPool: {} as any, runtimePool: {} as any,
        markupPct: 0, markupSource: 'global', appId: 'app-1', userId: 'user-1', region: 'us-east-1',
      } as any,
      { model: 'anthropic/claude-opus-4.8', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] },
      { anthropicVersion: '2023-06-01' },
    );
    expect(native).toHaveBeenCalled();
    expect(result.status).toBe(200);
    expect((result.body as any).content[0]).toEqual({ type: 'text', text: 'native hi' });
  });
});

describe('routeMessages (native passthrough, non-streaming)', () => {
  it('acquires lease, settles, and writes usage row after native call', async () => {
    vi.mocked(readCatalogEntry).mockResolvedValue({
      canonicalId: 'anthropic/claude-opus-4.8',
      routers: [{ name: 'provider-secondary', upstreamId: 'anthropic.claude-opus-4-8', promptPricePerMtok: 3, completionPricePerMtok: 15, contextLength: 200000 }],
    } as any);
    vi.mocked(rankRoutersForModel).mockReturnValue([
      { name: 'provider-secondary', upstreamId: 'anthropic.claude-opus-4-8', promptPricePerMtok: 3, completionPricePerMtok: 15, contextLength: 200000 }
    ] as any);

    const native = vi.fn().mockResolvedValue({
      status: 200,
      body: {
        id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-4.8',
        content: [{ type: 'text', text: 'hello' }], stop_reason: 'end_turn',
        usage: { input_tokens: 5, output_tokens: 3 }
      },
      usage: { promptTokens: 5, completionTokens: 3, totalCost: null, reasoningTokens: 2 },
      providerCostUsd: null,
    });
    const adapters = new Map<string, any>([
      ['provider-secondary', {
        name: 'provider-secondary',
        capabilities: { supportsNativeMessages: () => true },
        toUpstreamId: (id: string) => id,
        nativeMessages: native,
      }],
    ]);

    const { writeAiUsageRow } = await import('./usage-log.js');
    const { settleAfterCall } = await import('./billing-gate.js');

    await routeMessages(
      {
        adapters, redis: {} as any,
        platformPool: {} as any, runtimePool: {} as any,
        markupPct: 0, markupSource: 'global', appId: 'app-1', userId: 'user-1', region: 'us-east-1',
      } as any,
      { model: 'anthropic/claude-opus-4.8', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] },
      { anthropicVersion: '2023-06-01' },
    );

    expect(writeAiUsageRow).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ promptTokens: 5, completionTokens: 3, reasoningTokens: 2 }),
    );
    expect(settleAfterCall).toHaveBeenCalled();
  });
});

describe('routeMessages (native passthrough, non-streaming, with reasoning tokens)', () => {
  it('forwards reasoningTokens from adapter usage to writeAiUsageRow', async () => {
    vi.mocked(readCatalogEntry).mockResolvedValue({
      canonicalId: 'anthropic/claude-opus-4.8',
      routers: [{ name: 'provider-secondary', upstreamId: 'anthropic.claude-opus-4-8', promptPricePerMtok: 3, completionPricePerMtok: 15, contextLength: 200000 }],
    } as any);
    vi.mocked(rankRoutersForModel).mockReturnValue([
      { name: 'provider-secondary', upstreamId: 'anthropic.claude-opus-4-8', promptPricePerMtok: 3, completionPricePerMtok: 15, contextLength: 200000 }
    ] as any);

    const native = vi.fn().mockResolvedValue({
      status: 200,
      body: {
        id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-4.8',
        content: [{ type: 'text', text: 'result' }], stop_reason: 'end_turn',
        usage: { input_tokens: 4, output_tokens: 6, reasoning_tokens: 100 }
      },
      usage: { promptTokens: 4, completionTokens: 6, totalCost: null, reasoningTokens: 100 },
      providerCostUsd: null,
    });
    const adapters = new Map<string, any>([
      ['provider-secondary', {
        name: 'provider-secondary',
        capabilities: { supportsNativeMessages: () => true },
        toUpstreamId: (id: string) => id,
        nativeMessages: native,
      }],
    ]);

    const { writeAiUsageRow } = await import('./usage-log.js');

    await routeMessages(
      {
        adapters, redis: {} as any,
        platformPool: {} as any, runtimePool: {} as any,
        markupPct: 0, markupSource: 'global', appId: 'app-1', userId: 'user-1', region: 'us-east-1',
      } as any,
      { model: 'anthropic/claude-opus-4.8', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] },
      { anthropicVersion: '2023-06-01' },
    );

    expect(writeAiUsageRow).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ promptTokens: 4, completionTokens: 6, reasoningTokens: 100 }),
    );
  });
});

describe('routeMessages (native passthrough, non-streaming, error path)', () => {
  it('settles with 0 credits when adapter.nativeMessages rejects', async () => {
    vi.mocked(readCatalogEntry).mockResolvedValue({
      canonicalId: 'anthropic/claude-opus-4.8',
      routers: [{ name: 'provider-secondary', upstreamId: 'anthropic.claude-opus-4-8', promptPricePerMtok: 3, completionPricePerMtok: 15, contextLength: 200000 }],
    } as any);
    vi.mocked(rankRoutersForModel).mockReturnValue([
      { name: 'provider-secondary', upstreamId: 'anthropic.claude-opus-4-8', promptPricePerMtok: 3, completionPricePerMtok: 15, contextLength: 200000 }
    ] as any);

    const native = vi.fn().mockRejectedValue(new Error('upstream timeout'));
    const adapters = new Map<string, any>([
      ['provider-secondary', {
        name: 'provider-secondary',
        capabilities: { supportsNativeMessages: () => true },
        toUpstreamId: (id: string) => id,
        nativeMessages: native,
      }],
    ]);

    const { settleAfterCall } = await import('./billing-gate.js');
    vi.mocked(settleAfterCall).mockClear();

    await expect(routeMessages(
      {
        adapters, redis: {} as any,
        platformPool: {} as any, runtimePool: {} as any,
        markupPct: 0, markupSource: 'global', appId: 'app-1', userId: 'user-1', region: 'us-east-1',
      } as any,
      { model: 'anthropic/claude-opus-4.8', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] },
      { anthropicVersion: '2023-06-01' },
    )).rejects.toThrow('upstream timeout');

    expect(settleAfterCall).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      0,
    );
  });
});

describe('routeMessages (native passthrough, streaming)', () => {
  it('settles lease and writes usage row after draining stream', async () => {
    vi.mocked(readCatalogEntry).mockResolvedValue({
      canonicalId: 'anthropic/claude-opus-4.8',
      routers: [{ name: 'provider-secondary', upstreamId: 'anthropic.claude-opus-4-8', promptPricePerMtok: 3, completionPricePerMtok: 15, contextLength: 200000 }],
    } as any);
    vi.mocked(rankRoutersForModel).mockReturnValue([
      { name: 'provider-secondary', upstreamId: 'anthropic.claude-opus-4-8', promptPricePerMtok: 3, completionPricePerMtok: 15, contextLength: 200000 }
    ] as any);

    // Build a minimal Anthropic SSE stream
    const enc = new TextEncoder();
    const events = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":0}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].map(s => enc.encode(s));

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of events) controller.enqueue(chunk);
        controller.close();
      },
    });

    const native = vi.fn().mockResolvedValue({ status: 200, stream });
    const adapters = new Map<string, any>([
      ['provider-secondary', {
        name: 'provider-secondary',
        capabilities: { supportsNativeMessages: () => true },
        toUpstreamId: (id: string) => id,
        nativeMessages: native,
      }],
    ]);

    const { writeAiUsageRow } = await import('./usage-log.js');
    const { settleAfterCall } = await import('./billing-gate.js');

    const result = await routeMessages(
      {
        adapters, redis: {} as any,
        platformPool: {} as any, runtimePool: {} as any,
        markupPct: 0, markupSource: 'global', appId: 'app-1', userId: 'user-1', region: 'us-east-1',
      } as any,
      { model: 'anthropic/claude-opus-4.8', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }], stream: true },
      { anthropicVersion: '2023-06-01' },
    );

    // Drain the stream to trigger settlement
    expect(result.stream).toBeDefined();
    const reader = result.stream!.getReader();
    while (true) {
      const { done } = await reader.read();
      if (done) break;
    }

    expect(settleAfterCall).toHaveBeenCalled();
    expect(writeAiUsageRow).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ promptTokens: 10, completionTokens: 5 }),
    );
  });
});

describe('routeMessages (native passthrough, streaming, thinking tokens)', () => {
  it('accumulates thinking_delta text and writes reasoningTokens to usage row', async () => {
    vi.mocked(readCatalogEntry).mockResolvedValue({
      canonicalId: 'anthropic/claude-opus-4.8',
      routers: [{ name: 'provider-secondary', upstreamId: 'anthropic.claude-opus-4-8', promptPricePerMtok: 3, completionPricePerMtok: 15, contextLength: 200000 }],
    } as any);
    vi.mocked(rankRoutersForModel).mockReturnValue([
      { name: 'provider-secondary', upstreamId: 'anthropic.claude-opus-4-8', promptPricePerMtok: 3, completionPricePerMtok: 15, contextLength: 200000 }
    ] as any);

    // Build a stream that includes thinking_delta events followed by normal text.
    const enc = new TextEncoder();
    const events = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":12,"output_tokens":0}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Let me reason about this."}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"The answer is 42."}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":20}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].map(s => enc.encode(s));

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of events) controller.enqueue(chunk);
        controller.close();
      },
    });

    const native = vi.fn().mockResolvedValue({ status: 200, stream });
    const adapters = new Map<string, any>([
      ['provider-secondary', {
        name: 'provider-secondary',
        capabilities: { supportsNativeMessages: () => true },
        toUpstreamId: (id: string) => id,
        nativeMessages: native,
      }],
    ]);

    const { writeAiUsageRow } = await import('./usage-log.js');
    vi.mocked(writeAiUsageRow).mockClear();

    const result = await routeMessages(
      {
        adapters, redis: {} as any,
        platformPool: {} as any, runtimePool: {} as any,
        markupPct: 0, markupSource: 'global', appId: 'app-1', userId: 'user-1', region: 'us-east-1',
      } as any,
      { model: 'anthropic/claude-opus-4.8', max_tokens: 200, messages: [{ role: 'user', content: 'think' }], stream: true },
      { anthropicVersion: '2023-06-01' },
    );

    // Drain the stream to trigger settlement
    expect(result.stream).toBeDefined();
    const reader = result.stream!.getReader();
    while (true) {
      const { done } = await reader.read();
      if (done) break;
    }

    // estimatePromptTokens is mocked to return 10; since thinkingText is non-empty,
    // reasoningTokens should be set to 10 in the usage row.
    expect(writeAiUsageRow).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ promptTokens: 12, completionTokens: 20, reasoningTokens: 10 }),
    );
  });
});

describe('routeMessages (native): real cost and list pricing', () => {
  // 10 input at $3 + 1M cached at $0.30 = $0.30003 at list, $0.240024 at 20% off. The mocked estimate is $0.001.
  const usage = { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 1_000_000 };
  const listPrice = {
    rates: { input: 3, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6, output: 15 }, longPrompt: null,
  };
  const discounted = { discountPct: 20, markupPct: 10, markupSource: 'special' };

  async function run(streaming: boolean, pricing: object, realCost: number | null) {
    const { writeAiUsageRow } = await import('./usage-log.js');
    vi.mocked(writeAiUsageRow).mockClear();
    const router = { name: 'provider-secondary', upstreamId: 'x', promptPricePerMtok: 3, completionPricePerMtok: 15, contextLength: 200000 };
    vi.mocked(readCatalogEntry).mockResolvedValue({ canonicalId: 'anthropic/claude-opus-4.8', routers: [router] } as any);
    vi.mocked(rankRoutersForModel).mockReturnValue([router] as any);
    const costFetcher = async () => realCost;
    const nativeMessages = async () => (streaming
      ? {
          status: 200, costFetcher,
          stream: new Response(
            `data: ${JSON.stringify({ type: 'message_start', message: { usage } })}\n\n`
            + `data: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 0 } })}\n\n`,
          ).body,
        }
      : { status: 200, body: { usage }, usage: null, providerCostUsd: null, costFetcher });
    const adapter = {
      name: 'provider-secondary', capabilities: { supportsNativeMessages: () => true },
      toUpstreamId: (id: string) => id, nativeMessages,
    };
    const result = await routeMessages(
      {
        adapters: new Map([['provider-secondary', adapter]]), redis: {}, platformPool: {}, runtimePool: {},
        markupPct: 20, markupSource: 'global', listPrice, appId: 'a', userId: 'u', region: 'r', ...pricing,
      } as any,
      { model: 'anthropic/claude-opus-4.8', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }], stream: streaming },
      { anthropicVersion: '2023-06-01' },
    );
    if (result.stream) await new Response(result.stream).text();
    await vi.waitFor(() => expect(writeAiUsageRow).toHaveBeenCalled());
    return vi.mocked(writeAiUsageRow).mock.calls[0][1];
  }

  describe.each([[false], [true]])('streaming: %s', (streaming) => {
    it('records the real cost without changing what a cost-plus-markup org pays', async () => {
      const row = await run(streaming, {}, 0.2);
      expect(row).toMatchObject({ providerCostUsd: 0.2, costSource: 'upstream', markupSource: 'global' });
      expect(row.chargedCreditsUsd).toBeCloseTo(0.0012, 9);
      expect(row.listCostUsd).toBeCloseTo(0.30003, 9);
    });

    it('charges a list-priced org the discount off list', async () => {
      const row = await run(streaming, discounted, 0.2);
      expect(row.markupSource).toBe('list');
      expect(row.chargedCreditsUsd).toBeCloseTo(0.240024, 9);
    });

    it('sets the minimum from the real cost', async () => {
      const row = await run(streaming, discounted, 0.29);
      expect(row.markupSource).toBe('list_floor');
      expect(row.chargedCreditsUsd).toBeCloseTo(0.319, 9);
    });

    it('marks the cost as an estimate when the lookup fails', async () => {
      const row = await run(streaming, discounted, null);
      expect(row).toMatchObject({ providerCostUsd: 0.001, costSource: 'catalog', markupSource: 'list' });
    });
  });
});
