import type { Request as ExpressRequest, Response as ExpressResponse } from "express";

export interface ParsedSseFrame {
  event: string;
  data: string;
}

export function parseSseFrame(block: string): ParsedSseFrame | null {
  let event = "message";
  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (!line || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") dataLines.push(value);
  }
  if (dataLines.length === 0) return null;
  return { event, data: dataLines.join("\n") };
}

/**
 * One SSE response to the browser. Sends headers immediately, pings on an
 * interval so proxies keep the connection open, and aborts the upstream
 * request when the client goes away before the stream finishes.
 */
export class SseSession {
  private readonly controller = new AbortController();
  private readonly listeners: Array<() => void> = [];
  private pingTimer: NodeJS.Timeout | null = null;
  private clientClosed = false;
  private finished = false;

  constructor(
    req: ExpressRequest,
    private readonly res: ExpressResponse,
    heartbeatMs: number,
  ) {
    const markClosed = (): void => {
      if (this.finished) return;
      this.clientClosed = true;
      this.stopTimer();
      this.controller.abort();
      for (const listener of this.listeners) {
        try {
          listener();
        } catch {
          // Client is gone; listener cleanup errors should not crash the process.
        }
      }
      this.listeners.length = 0;
    };

    // Only the response tells us whether the client can still receive data;
    // req.destroyed can already be true after the JSON body has been read.
    if (res.destroyed || res.writableEnded) {
      markClosed();
      return;
    }

    res.status(200);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();
    req.socket.setNoDelay(true);

    res.on("close", markClosed);
    this.pingTimer = setInterval(() => this.comment("ping"), heartbeatMs);
    this.pingTimer.unref?.();
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get aborted(): boolean {
    return this.clientClosed;
  }

  get ended(): boolean {
    return this.finished || this.clientClosed;
  }

  onClientClose(listener: () => void): void {
    if (this.clientClosed) listener();
    else this.listeners.push(listener);
  }

  send(event: string, data: unknown): boolean {
    if (this.ended) return false;
    this.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    return true;
  }

  comment(text: string): void {
    if (this.ended) return;
    this.res.write(`: ${text}\n\n`);
  }

  finish(): void {
    if (this.finished) return;
    this.finished = true;
    this.stopTimer();
    if (!this.res.writableEnded) this.res.end();
  }

  private stopTimer(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }
}

export interface PumpResult {
  done: Record<string, unknown> | null;
  sawDone: boolean;
  traceCount: number;
}

/**
 * Forward upstream SSE frames to the client as they arrive. `trace` frames are
 * forwarded immediately and handed to `onEvent`; the terminal `done` frame is
 * captured and returned so the caller can enrich it before sending.
 */
export type SseEventHandler = (
  eventName: string,
  payload: Record<string, unknown>,
) => void | Promise<void>;

export async function pumpSse(
  upstream: Response,
  session: SseSession,
  onEvent: SseEventHandler,
): Promise<PumpResult> {
  if (!upstream.body) throw new Error("ai-service returned no stream body");
  const reader = upstream.body.getReader();
  session.onClientClose(() => {
    void reader.cancel().catch(() => undefined);
  });
  const decoder = new TextDecoder();
  let buffer = "";
  const result: PumpResult = { done: null, sawDone: false, traceCount: 0 };

  const handleBlock = async (block: string): Promise<void> => {
    const frame = parseSseFrame(block);
    if (!frame) return;
    let payload: unknown;
    try {
      payload = JSON.parse(frame.data);
    } catch {
      return;
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
    const record = payload as Record<string, unknown>;
    if (frame.event === "done") {
      result.done = record;
      result.sawDone = true;
      return;
    }
    if (frame.event === "trace") result.traceCount += 1;
    session.send(frame.event, record);
    await onEvent(frame.event, record);
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let match = /\r?\n\r?\n/.exec(buffer);
    while (match) {
      const block = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      await handleBlock(block);
      match = /\r?\n\r?\n/.exec(buffer);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) await handleBlock(buffer);
  return result;
}
