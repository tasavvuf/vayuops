/**
 * Server-sent events reader for POST streams (`/api/runs`, `/api/runs/:id/decision`).
 *
 * `EventSource` only does GET, so the gateway streams over a normal fetch
 * response. The parser follows the WHATWG event-stream rules closely enough
 * for gateway output: LF, CRLF, and CR line endings, multi-line `data:`
 * fields, `event:` names, `id:`, `retry:`, and comment heartbeats.
 */

export interface SseFrame {
  event: string;
  data: string;
  id?: string;
  retry?: number;
}

export class SseParser {
  private buffer = "";
  private skipLF = false;
  private dataLines: string[] = [];
  private eventName = "";
  private lastId: string | undefined;
  private retry: number | undefined;

  /** Feed decoded text; returns every frame completed by this chunk. */
  feed(chunk: string): SseFrame[] {
    let text = chunk;
    if (this.skipLF) {
      // The previous chunk ended with CR that was treated as a line break.
      this.skipLF = false;
      if (text.startsWith("\n")) text = text.slice(1);
    }
    this.buffer += text;
    if (this.buffer.endsWith("\r")) {
      // A trailing CR is a line break; if LF starts the next chunk, drop it.
      this.buffer = `${this.buffer.slice(0, -1)}\n`;
      this.skipLF = true;
    }
    const normalized = this.buffer.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const parts = normalized.split("\n");
    this.buffer = parts.pop() ?? "";
    const frames: SseFrame[] = [];
    for (const line of parts) this.processLine(line, frames);
    return frames;
  }

  /**
   * Dispatch any buffered event at end of stream. The spec drops incomplete
   * events, but a gateway close right after `data:` without the final blank
   * line should not lose the last frame.
   */
  flush(): SseFrame[] {
    const frames: SseFrame[] = [];
    if (this.buffer.length > 0) {
      const line = this.buffer;
      this.buffer = "";
      this.processLine(line, frames);
    }
    this.dispatch(frames);
    return frames;
  }

  private processLine(line: string, frames: SseFrame[]): void {
    if (line === "") {
      this.dispatch(frames);
      return;
    }
    if (line.startsWith(":")) return;

    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);

    if (field === "data") {
      this.dataLines.push(value);
    } else if (field === "event") {
      this.eventName = value;
    } else if (field === "id") {
      if (!value.includes("\0")) this.lastId = value;
    } else if (field === "retry") {
      if (/^\d+$/.test(value)) this.retry = Number(value);
    }
  }

  private dispatch(frames: SseFrame[]): void {
    if (this.dataLines.length === 0) {
      this.eventName = "";
      return;
    }
    const frame: SseFrame = {
      event: this.eventName || "message",
      data: this.dataLines.join("\n"),
    };
    if (this.lastId !== undefined) frame.id = this.lastId;
    if (this.retry !== undefined) frame.retry = this.retry;
    frames.push(frame);
    this.dataLines = [];
    this.eventName = "";
  }
}

/** Parse a frame's JSON payload. Returns null for non-JSON data instead of throwing. */
export function parseFrameJson<T>(frame: SseFrame): T | null {
  try {
    return JSON.parse(frame.data) as T;
  } catch {
    return null;
  }
}

/** Read a fetch body stream and yield SSE frames as they arrive. */
export async function* readSseFrames(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<SseFrame, void, void> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  const parser = new SseParser();
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    for (;;) {
      if (signal?.aborted) throw new DOMException("stream aborted", "AbortError");
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        for (const frame of parser.feed(decoder.decode(value, { stream: true }))) {
          yield frame;
        }
      }
    }
    if (signal?.aborted) throw new DOMException("stream aborted", "AbortError");
    const tail = decoder.decode();
    const frames = tail ? parser.feed(tail) : [];
    for (const frame of frames) yield frame;
    for (const frame of parser.flush()) yield frame;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      // Reader already cancelled.
    }
  }
}
