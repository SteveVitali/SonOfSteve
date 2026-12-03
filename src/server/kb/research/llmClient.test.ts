import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  initModelConfig,
  reloadModelConfig,
  saveModelConfig,
} from "../../../shared/modelConfig.js";
import { _resetResearchLLMClient, getResearchLLMClient } from "./llmClient.js";

let tempDir: string;
let configPath: string;

beforeEach(() => {
  tempDir = join(tmpdir(), `llmclient-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(tempDir, { recursive: true });
  configPath = join(tempDir, "model-config.yaml");
  vi.stubEnv("SOS_RESEARCH_LLM_API_KEY", "test-key");
  _resetResearchLLMClient();
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tempDir, { recursive: true, force: true });
});

describe("getResearchLLMClient", () => {
  it("picks up a research model saved from the Models page without a restart", () => {
    initModelConfig(configPath);
    saveModelConfig({ research: "model-a" });
    const first = getResearchLLMClient();
    expect(first.config.model).toBe("model-a");
    // Still cached while the model is unchanged.
    expect(getResearchLLMClient()).toBe(first);

    saveModelConfig({ research: "model-b" });
    expect(getResearchLLMClient().config.model).toBe("model-b");
  });

  it("picks up a research model from a reloaded model-config.yaml", () => {
    writeFileSync(configPath, "research: model-a\n", "utf-8");
    initModelConfig(configPath);
    expect(getResearchLLMClient().config.model).toBe("model-a");

    writeFileSync(configPath, "research: model-c\n", "utf-8");
    reloadModelConfig();
    expect(getResearchLLMClient().config.model).toBe("model-c");
  });
});
