import { describe, expect, it } from "vitest";
import { SseParser, parseFrameJson, readSseFrames, type SseFrame } from "./sse";

function collect(parser: SseParser, chunks: string[]): SseFrame[] {
  const frames: SseFrame[] = [];
  for (const chunk of chunks) frames.push(...parser.feed(chunk));
  return frames;
}

describe("SseParser", () => {
  it("parses event frames split at arbitrary chunk boundaries", () => {
    const parser = new SseParser();
    const frames = collect(parser, [
      "event: tra",
      'ce\ndata: {"seq":1,"type":"node_start"}\n',
      "\nevent: done\r",
      '\ndata: {"run_id":"r1"}\r\n\r\n',
    ]);
    expect(frames).toEqual([
      { event: "trace", data: '{"seq":1,"type":"node_start"}' },
      { event: "done", data: '{"run_id":"r1"}' },
    ]);
  });

  it("joins multi-line data, ignores comments, and keeps event names per frame", () => {
    const parser = new SseParser();
    const frames = collect(parser, [
      ": ping\n\n",
      "event: note\nid: 7\nretry: 1500\ndata: first line\ndata: second line\n\n",
      "data: unnamed\n\n",
    ]);
    expect(frames).toEqual([
      { event: "note", data: "first line\nsecond line", id: "7", retry: 1500 },
      { event: "message", data: "unnamed", id: "7", retry: 1500 },
    ]);
  });

  it("handles CR-only line endings and a lone trailing CR without losing the event", () => {
    const parser = new SseParser();
    expect(parser.feed("event: trace\rdata: {}\r")).toEqual([]);
    expect(parser.feed("\r")).toEqual([{ event: "trace", data: "{}" }]);
    // A CRLF split across chunks is one line break, not two.
    expect(parser.feed("event: a\r")).toEqual([]);
    expect(parser.feed("\ndata: 1\r\n")).toEqual([]);
    expect(parser.feed("\r\n")).toEqual([{ event: "a", data: "1" }]);
  });

  it("flushes an unterminated final event at end of stream", () => {
    const parser = new SseParser();
    expect(parser.feed('event: done\ndata: {"ok":true}')).toEqual([]);
    expect(parser.flush()).toEqual([{ event: "done", data: '{"ok":true}' }]);
    expect(parser.flush()).toEqual([]);
  });

  it("resets the event name on a blank line without data and strips one leading space", () => {
    const parser = new SseParser();
    const frames = collect(parser, ["event: trace\n\ndata:  two spaces\n\n"]);
    expect(frames).toEqual([{ event: "message", data: " two spaces" }]);
    expect(parser.feed(": heartbeat\n\n")).toEqual([]);
  });

  it("parses JSON payloads and returns null for invalid data", () => {
    expect(parseFrameJson<{ ok: boolean }>({ event: "done", data: '{"ok":true}' })).toEqual({
      ok: true,
    });
    expect(parseFrameJson({ event: "done", data: "not json" })).toBeNull();
  });
});

describe("readSseFrames", () => {
  function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });
  }

  it("yields parsed frames from a byte stream including multibyte splits", async () => {
    const encoder = new TextEncoder();
    const bytes = encoder.encode('event: trace\ndata: {"note":"वायु"}\n\n');
    const splitAt = bytes.indexOf(0xe0) + 1;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, splitAt));
        controller.enqueue(bytes.slice(splitAt));
        controller.close();
      },
    });
    const frames: SseFrame[] = [];
    for await (const frame of readSseFrames(stream)) frames.push(frame);
    expect(frames).toEqual([{ event: "trace", data: '{"note":"वायु"}' }]);
  });

  it("stops when the signal aborts", async () => {
    const controller = new AbortController();
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(streamController) {
        pulls += 1;
        if (pulls === 1) {
          streamController.enqueue(new TextEncoder().encode(": ping\n\n"));
        } else {
          controller.abort();
          streamController.close();
        }
      },
    });
    const seen: SseFrame[] = [];
    await expect(
      (async () => {
        for await (const frame of readSseFrames(stream, controller.signal)) seen.push(frame);
      })(),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(seen).toHaveLength(0);
  });

  it("yields a trailing event that was never terminated by a blank line", async () => {
    const frames: SseFrame[] = [];
    for await (const frame of readSseFrames(streamOf(["event: done\ndata: {}"]))) {
      frames.push(frame);
    }
    expect(frames).toEqual([{ event: "done", data: "{}" }]);
  });
});
