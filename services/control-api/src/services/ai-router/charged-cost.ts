/**
 * Customer-facing cost on gateway responses.
 *
 * Upstream routers put their own price in the response body (OpenRouter's
 * `usage.cost` / `usage.cost_details`, older `usage.total_cost`). Passing that
 * through shows the customer our wholesale cost, before markup, instead of what
 * we actually debited. Every gateway response that carries a `usage` object
 * therefore gets its upstream cost fields removed and `usage.cost` set to the
 * credits we charged (provider cost x markup; 0 when a promo covered the call).
 */

/** Upstream cost fields that must never reach the customer. */
const UPSTREAM_COST_KEYS = ['cost', 'total_cost', 'cost_details', 'upstream_inference_cost'] as const;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Return `usage` with upstream cost fields removed and, when `chargedUsd` is a
 * finite number, `cost` set to it. Non-objects are returned unchanged.
 */
export function chargedUsage<T>(usage: T, chargedUsd: number | null): T {
  if (!isRecord(usage)) return usage;
  const out: Record<string, unknown> = { ...usage };
  for (const k of UPSTREAM_COST_KEYS) delete out[k];
  if (typeof chargedUsd === 'number' && Number.isFinite(chargedUsd)) out.cost = chargedUsd;
  return out as T;
}

/**
 * Return `body` with its top-level `usage` rewritten by chargedUsage. Bodies
 * without a `usage` object are returned unchanged.
 */
export function withChargedCost<T>(body: T, chargedUsd: number | null): T {
  if (!isRecord(body) || !isRecord(body.usage)) return body;
  return { ...body, usage: chargedUsage(body.usage, chargedUsd) } as T;
}

interface SseEvent {
  /** Lines of the event other than `data:` lines (event:, id:, comments), in order. */
  otherLines: string[];
  /** Joined `data:` payload, or null when the event has none. */
  data: string | null;
  /** Parsed JSON payload, or null when absent or not JSON. */
  json: any;
  raw: string;
}

function parseEvent(raw: string): SseEvent {
  const otherLines: string[] = [];
  const dataLines: string[] = [];
  for (const line of raw.split('\n')) {
    if (line.startsWith('data:')) dataLines.push(line.slice(line.startsWith('data: ') ? 6 : 5));
    else otherLines.push(line);
  }
  const data = dataLines.length > 0 ? dataLines.join('\n') : null;
  let json: any = null;
  if (data !== null && data.trim() !== '' && data.trim() !== '[DONE]') {
    try { json = JSON.parse(data); } catch { json = null; }
  }
  return { otherLines, data, json, raw };
}

function serializeEvent(ev: SseEvent, json: unknown): string {
  // Keep `event:`/`id:` lines in front of the data, as upstream sent them.
  const lines = ev.otherLines.filter(l => l !== '');
  lines.push(`data: ${JSON.stringify(json)}`);
  return lines.join('\n') + '\n\n';
}

export interface SseCostRewriteOptions {
  /** Called for every JSON event, in order, for token/cost accounting. */
  observe?: (json: any) => void;
  /** True for an event whose usage should carry the charged cost (e.g. a chat chunk with `usage`). */
  isCostCarrier: (json: any) => boolean;
  /** True for the stream's end marker (`[DONE]`, Anthropic `message_stop`). It and everything after it is held until settle. */
  isTerminal: (data: string | null, json: any) => boolean;
  /** Return the event's JSON with the given cost applied (null = strip upstream cost only). */
  applyCost: (json: any, chargedUsd: number | null) => any;
  /**
   * Build a closing usage event from the last cost carrier, for streams where
   * more events followed it and it was therefore already sent on, in order.
   */
  closingEvent: (json: any, chargedUsd: number) => any;
  /** Remove upstream cost from an event that is not a carrier but nests a usage object (default: unchanged). */
  stripCost?: (json: any) => any;
  /** Settle the call once upstream has finished; resolves to the credits charged, or null if unknown. */
  settle: () => Promise<number | null>;
}

/**
 * Re-emit an SSE stream so its final usage event carries our charged cost.
 *
 * Events keep their order and pass straight through except: a cost-carrying
 * event is held until the next event shows whether it was the last one, and the
 * terminal marker plus anything after it is held. If another event does follow
 * a held carrier, the carrier goes out first, in place, with upstream cost
 * stripped. When upstream ends we settle, then send `cost` = charged on the held
 * carrier (or on a closing usage event if the last carrier already went out),
 * then the terminal events. The client therefore sees end-of-stream only after billing, which adds
 * the settle latency (bounded by the cost lookup's own timeout) to the tail.
 * On an upstream error the stream errors as before and the call is still settled.
 */
export function rewriteSseCost(
  upstream: ReadableStream<Uint8Array>,
  opts: SseCostRewriteOptions,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = '';
  let heldCarrier: SseEvent | null = null;
  let releasedCarrier: SseEvent | null = null;
  const heldTail: SseEvent[] = [];

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit = (s: string) => controller.enqueue(encoder.encode(s));
      const handle = (raw: string) => {
        if (raw.trim() === '') return;
        const ev = parseEvent(raw);
        if (ev.json !== null) {
          try { opts.observe?.(ev.json); } catch { /* accounting must not break the stream */ }
        }
        if (heldTail.length > 0 || opts.isTerminal(ev.data, ev.json)) { heldTail.push(ev); return; }
        // Comments and other non-JSON events (keep-alives) carry no content, so
        // they don't force a held carrier out.
        if (ev.json === null) { emit(ev.raw + '\n\n'); return; }
        if (heldCarrier) {
          emit(serializeEvent(heldCarrier, opts.applyCost(heldCarrier.json, null)));
          releasedCarrier = heldCarrier;
          heldCarrier = null;
        }
        if (opts.isCostCarrier(ev.json)) { heldCarrier = ev; return; }
        const stripped = opts.stripCost ? opts.stripCost(ev.json) : ev.json;
        emit(stripped === ev.json ? ev.raw + '\n\n' : serializeEvent(ev, stripped));
      };
      const drain = (final: boolean) => {
        buffer = buffer.replace(/\r\n/g, '\n');
        let idx: number;
        while ((idx = buffer.indexOf('\n\n')) >= 0) {
          handle(buffer.slice(0, idx));
          buffer = buffer.slice(idx + 2);
        }
        if (final && buffer.length > 0) { handle(buffer); buffer = ''; }
      };

      const reader = upstream.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          drain(false);
        }
        buffer += decoder.decode();
        drain(true);
      } catch (err) {
        controller.error(err);
        try { await opts.settle(); } catch { /* settle logs its own errors */ }
        return;
      }

      let charged: number | null = null;
      try { charged = await opts.settle(); } catch { charged = null; }
      // Assigned inside `handle`, which TypeScript's narrowing can't see.
      const last = heldCarrier as SseEvent | null;
      const released = releasedCarrier as SseEvent | null;
      if (last) emit(serializeEvent(last, opts.applyCost(last.json, charged)));
      else if (released && charged !== null) emit(serializeEvent(released, opts.closingEvent(released.json, charged)));
      for (const ev of heldTail) emit(ev.raw + '\n\n');
      controller.close();
    },
  });
}
