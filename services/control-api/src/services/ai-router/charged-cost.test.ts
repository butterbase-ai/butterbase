import { describe, it, expect, vi } from 'vitest';
import { chargedUsage, withChargedCost, rewriteSseCost } from './charged-cost.js';
import { wrapStreamForSettlement } from './router.js';

function makeStream(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let out = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) return out + dec.decode();
    out += dec.decode(value, { stream: true });
  }
}

function dataEvents(sse: string): string[] {
  return sse.split('\n\n').filter(Boolean).map(e => e.split('\n').find(l => l.startsWith('data: '))!.slice(6));
}

describe('withChargedCost / chargedUsage', () => {
  it('replaces upstream cost with what we charged and strips upstream cost details', () => {
    const body = {
      id: 'x',
      usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.001, total_cost: 0.001, cost_details: { upstream_inference_cost: 0.0009 }, is_byok: false },
    };
    expect(withChargedCost(body, 0.0012)).toEqual({
      id: 'x',
      usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.0012, is_byok: false },
    });
  });

  it('adds cost when upstream sent none (ImaRouter)', () => {
    expect(withChargedCost({ usage: { prompt_tokens: 1 } }, 0.5)).toEqual({ usage: { prompt_tokens: 1, cost: 0.5 } });
  });

  it('reports 0 for a promo-covered call', () => {
    expect(withChargedCost({ usage: { cost: 0.2 } }, 0)).toEqual({ usage: { cost: 0 } });
  });

  it('strips upstream cost without adding one when the charge is unknown', () => {
    expect(chargedUsage({ prompt_tokens: 1, cost: 0.2 }, null)).toEqual({ prompt_tokens: 1 });
  });

  it('leaves bodies without usage alone', () => {
    const body = { error: { message: 'x' } };
    expect(withChargedCost(body, 1)).toBe(body);
    expect(withChargedCost(null, 1)).toBeNull();
  });
});

describe('wrapStreamForSettlement — customer-facing cost', () => {
  it('puts the charged cost on the final usage chunk, before [DONE], replacing OpenRouter cost', async () => {
    const upstream = makeStream([
      'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2,"cost":0.001,"cost_details":{"upstream_inference_cost":0.001}}}\n\n',
      'data: [DONE]\n\n',
    ]);
    let seenProviderCost: number | null = null;
    const out = await readAll(wrapStreamForSettlement(upstream, async (_u, providerCost) => {
      seenProviderCost = providerCost;
      return 0.0012;
    }));
    expect(seenProviderCost).toBe(0.001); // billing still uses upstream's cost
    const events = dataEvents(out);
    expect(events).toHaveLength(3);
    expect(JSON.parse(events[0])).toEqual({ choices: [{ delta: { content: 'hi' } }] });
    expect(JSON.parse(events[1]).usage).toEqual({ prompt_tokens: 10, completion_tokens: 2, cost: 0.0012 });
    expect(events[2]).toBe('[DONE]');
  });

  it('adds cost from an ImaRouter cost lookup that only resolves after the stream ends', async () => {
    const upstream = makeStream([
      'data: {"choices":[{"delta":{"content":"a"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":1}}\n\n',
      'data: [DONE]\n\n',
    ]);
    const costFetcher = vi.fn().mockResolvedValue(0.0005);
    const out = await readAll(wrapStreamForSettlement(upstream, async (_u, providerCost) => (providerCost ?? 0) * 1.2, costFetcher));
    expect(costFetcher).toHaveBeenCalledOnce();
    const usage = JSON.parse(dataEvents(out)[1]).usage;
    expect(usage.cost).toBeCloseTo(0.0006, 10);
  });

  it('strips cost from earlier usage chunks and charges only the last one', async () => {
    const upstream = makeStream([
      'data: {"choices":[{"delta":{"content":"a"}}],"usage":{"prompt_tokens":5,"completion_tokens":1,"cost":0.1}}\n\n',
      'data: {"choices":[{"delta":{"content":"b"}}],"usage":{"prompt_tokens":5,"completion_tokens":2,"cost":0.2}}\n\n',
      'data: [DONE]\n\n',
    ]);
    const out = await readAll(wrapStreamForSettlement(upstream, async () => 0.3));
    const events = dataEvents(out).map(e => (e === '[DONE]' ? e : JSON.parse(e)));
    expect(events[0].usage).toEqual({ prompt_tokens: 5, completion_tokens: 1 });
    expect(events[0].choices[0].delta.content).toBe('a');
    expect(events[1].usage).toEqual({ prompt_tokens: 5, completion_tokens: 2, cost: 0.3 });
    expect(events[2]).toBe('[DONE]');
  });

  it('keeps text in order when usage arrives before the last content chunk', async () => {
    const upstream = makeStream([
      'data: {"id":"c1","choices":[{"delta":{"content":"a"}}],"usage":{"prompt_tokens":5,"completion_tokens":1,"cost":0.1}}\n\n',
      'data: {"id":"c1","choices":[{"delta":{"content":"b"}}]}\n\n',
      'data: {"id":"c1","choices":[{"delta":{"content":"c"},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ]);
    const out = await readAll(wrapStreamForSettlement(upstream, async () => 0.12));
    const raw = dataEvents(out);
    expect(raw.at(-1)).toBe('[DONE]');
    const events = raw.slice(0, -1).map(e => JSON.parse(e));
    expect(events.map(e => e.choices[0]?.delta.content ?? '').join('')).toBe('abc');
    // The early usage chunk goes out in place without upstream's cost; the
    // charge follows on a usage-only chunk, the shape OpenAI ends streams with.
    expect(events[0].usage).toEqual({ prompt_tokens: 5, completion_tokens: 1 });
    expect(events.at(-1)).toEqual({ id: 'c1', choices: [], usage: { prompt_tokens: 5, completion_tokens: 1, cost: 0.12 } });
  });

  it('reassembles events split across reads and CRLF line endings', async () => {
    const upstream = makeStream([
      'data: {"choices":[{"delta":{"content":"x"}}]}\r\n\r\ndata: {"usage":{"prompt_',
      'tokens":3,"completion_tokens":1,"cost":9}}\r\n\r\ndata: [DO',
      'NE]\r\n\r\n',
    ]);
    const out = await readAll(wrapStreamForSettlement(upstream, async () => 0.01));
    const events = dataEvents(out);
    expect(JSON.parse(events[1]).usage).toEqual({ prompt_tokens: 3, completion_tokens: 1, cost: 0.01 });
    expect(events[2]).toBe('[DONE]');
  });

  it('strips upstream cost when settle fails', async () => {
    const upstream = makeStream([
      'data: {"usage":{"prompt_tokens":3,"completion_tokens":1,"cost":9}}\n\n',
      'data: [DONE]\n\n',
    ]);
    const out = await readAll(wrapStreamForSettlement(upstream, async () => { throw new Error('db down'); }));
    expect(JSON.parse(dataEvents(out)[0]).usage).toEqual({ prompt_tokens: 3, completion_tokens: 1 });
  });

  it('still settles when upstream errors mid-stream', async () => {
    const upstream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"x"}}]}\n\n'));
        c.error(new Error('reset'));
      },
    });
    const onComplete = vi.fn().mockResolvedValue(0.1);
    await expect(readAll(wrapStreamForSettlement(upstream, onComplete))).rejects.toThrow('reset');
    expect(onComplete).toHaveBeenCalledOnce();
  });
});

describe('rewriteSseCost — Anthropic native stream', () => {
  it('reports the charged cost on message_delta and holds message_stop until settle', async () => {
    const upstream = makeStream([
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ]);
    const order: string[] = [];
    const out = await readAll(rewriteSseCost(upstream, {
      isCostCarrier: (j: any) => j?.type === 'message_delta' && !!j.usage,
      isTerminal: (_d, j: any) => j?.type === 'message_stop',
      applyCost: (j: any, c) => ({ ...j, usage: chargedUsage(j.usage, c) }),
      closingEvent: (j: any, c) => ({ ...j, usage: chargedUsage(j.usage, c) }),
      settle: async () => { order.push('settle'); return 0.002; },
    }));
    const events = out.split('\n\n').filter(Boolean);
    expect(events.map(e => e.split('\n')[0])).toEqual([
      'event: message_start', 'event: content_block_delta', 'event: message_delta', 'event: message_stop',
    ]);
    expect(JSON.parse(events[2].split('\n')[1].slice(6)).usage).toEqual({ output_tokens: 3, cost: 0.002 });
    expect(order).toEqual(['settle']);
  });
});
