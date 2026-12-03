import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { subscribeWorkerLogs, type WorkerLogLine } from "./api.js";

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  closed = false;
  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }
  close() {
    this.closed = true;
  }
  send(line: Partial<WorkerLogLine>) {
    this.onmessage?.({ data: JSON.stringify({ loop_index: 0, ts: "t", ...line }) });
  }
}

describe("worker log stream", () => {
  beforeEach(() => {
    FakeEventSource.instances = [];
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("localStorage", { getItem: () => "tok" });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("shares one connection between views, routing lines by worker", () => {
    const a: string[] = [];
    const b: string[] = [];
    const offA = subscribeWorkerLogs("w1", (l) => a.push(l.line));
    const offB = subscribeWorkerLogs("w2", (l) => b.push(l.line));
    expect(FakeEventSource.instances).toHaveLength(1);
    const es = FakeEventSource.instances[0];
    expect(es.url).toBe("/api/web/worker-logs?token=tok");

    es.send({ worker_id: "w1", line: "one" });
    es.send({ worker_id: "w2", line: "two" });
    expect([a, b]).toEqual([["one"], ["two"]]);

    offA();
    expect(es.closed).toBe(false);
    offB();
    expect(es.closed).toBe(true);
  });

  it("starts a view opened later with the lines already received", () => {
    const off1 = subscribeWorkerLogs("w1", () => {});
    FakeEventSource.instances[0].send({ worker_id: "w1", line: "earlier" });
    const late: string[] = [];
    const off2 = subscribeWorkerLogs("w1", (l) => late.push(l.line));
    expect(late).toEqual(["earlier"]);
    off1();
    off2();
  });

  it("resets views when the stream reconnects, since history is replayed", () => {
    const reset = vi.fn();
    const off = subscribeWorkerLogs("w1", () => {}, reset);
    FakeEventSource.instances[0].onopen?.();
    expect(reset).toHaveBeenCalledOnce();
    off();
  });
});
