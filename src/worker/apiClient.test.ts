import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkerApiClient } from "./apiClient.js";

const params = { query: "q", owner: "U1", scopes: ["plan_job", "all"] };

describe("WorkerApiClient.getUnifiedContext", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // Jobs call it without a catch or a fallback: a failure must mean no context, not a failed job.
  it("returns an empty context instead of throwing when the server can't be reached", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ECONNREFUSED")));
    const result = await new WorkerApiClient("http://server", "t").getUnifiedContext(params);
    expect(result.context).toBe("");
    expect(result.metadata.kb_items_used).toBe(0);
  });

  it("returns an empty context instead of throwing on an error status", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("boom", { status: 500 })));
    const result = await new WorkerApiClient("http://server", "t").getUnifiedContext(params);
    expect(result.context).toBe("");
  });
});
