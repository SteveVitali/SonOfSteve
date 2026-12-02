import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { kbCapability, memoryCapability, requireCapability } from "./requireCapability.js";

function app() {
  const a = express();
  a.use(requireCapability(kbCapability));
  a.all("*path", (_req, res) => {
    res.json({ ok: true });
  });
  return a;
}

describe("requireCapability", () => {
  beforeEach(() => {
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("SOS_EMBEDDING_API_KEY", "");
    vi.stubEnv("SOS_RESEARCH_LLM_API_KEY", "");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("answers 503 with the reason when the module is off", async () => {
    const res = await request(app()).post("/search").send({});
    expect(res.status).toBe(503);
    expect(res.body.capability).toBe("knowledge");
    expect(res.body.error).toMatch(/OPENAI_API_KEY/);
    expect((await request(app()).post("/research")).body.capability).toBe("research");
  });

  it("lets reads, deletes and keyword-index rebuilds through", async () => {
    expect((await request(app()).get("/")).status).toBe(200);
    expect((await request(app()).delete("/kb1")).status).toBe(200);
    expect((await request(app()).post("/kb1/fts/rebuild")).status).toBe(200);
  });

  it("lets everything through once a key is set", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-x");
    expect((await request(app()).post("/kb1/raptor/build")).status).toBe(200);
  });

  it("gates only memory search and reflection", () => {
    expect(memoryCapability({ method: "POST" })).toBe("memory");
    expect(memoryCapability({ method: "PUT" })).toBeNull();
  });
});
