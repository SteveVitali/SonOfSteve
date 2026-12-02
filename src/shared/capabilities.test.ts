import { describe, expect, it } from "vitest";
import { getCapabilities } from "./capabilities.js";

const enabled = (env: NodeJS.ProcessEnv) =>
  Object.entries(getCapabilities(env))
    .filter(([, c]) => c.enabled)
    .map(([name]) => name);

describe("getCapabilities", () => {
  it("turns every optional module off, with a reason, on an Anthropic-only setup", () => {
    const caps = getCapabilities({ ANTHROPIC_API_KEY: "sk-ant-x" });
    for (const c of Object.values(caps)) {
      expect(c.enabled).toBe(false);
      expect(c.reason).toMatch(/OPENAI_API_KEY/);
    }
  });

  it("turns everything on with one OpenAI-compatible key", () => {
    expect(enabled({ OPENAI_API_KEY: "sk-x" })).toEqual([
      "knowledge",
      "research",
      "memory",
      "images",
    ]);
  });

  it("honors per-module keys", () => {
    expect(enabled({ SOS_EMBEDDING_API_KEY: "a" })).toEqual(["knowledge"]);
    expect(enabled({ SOS_RESEARCH_LLM_API_KEY: "a" })).toEqual([]);
    expect(enabled({ SOS_EMBEDDING_API_KEY: "a", SOS_RESEARCH_LLM_API_KEY: "b" })).toEqual([
      "knowledge",
      "research",
      "memory",
    ]);
    expect(enabled({ SOS_IMAGE_API_KEY: "a" })).toEqual(["images"]);
  });
});
