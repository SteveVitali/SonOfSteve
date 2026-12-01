import { describe, expect, it, vi } from "vitest";
import { getStrategyConfig } from "../strategies.js";

const executeAgentTool = vi.fn();
const chatWithTools = vi.fn();
const chat = vi.fn();

vi.mock("../../kbRepo.js", () => ({ listEnabledKBsByScope: vi.fn().mockResolvedValue([]) }));
vi.mock("../auditRepo.js", () => ({ saveResearchSession: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../llmClient.js", () => {
  const client = {
    chat: (...a: unknown[]) => chat(...a),
    chatWithTools: (...a: unknown[]) => chatWithTools(...a),
    toAuditRecord: () => ({
      model: "m",
      purpose: "reasoning",
      prompt_tokens: 1,
      completion_tokens: 1,
      duration_ms: 1,
    }),
  };
  return { getResearchLLMClient: () => client, createResearchLLMClient: () => client };
});
vi.mock("./agentTools.js", () => ({
  AGENT_TOOL_DEFINITIONS: [],
  executeAgentTool: (...a: unknown[]) => executeAgentTool(...a),
}));

const { runResearchAgent } = await import("./agentLoop.js");

describe("runResearchAgent budget", () => {
  it("counts LLM calls made inside tools against max_llm_calls", async () => {
    // Every turn asks for two tool calls; each tool call makes one LLM call.
    chatWithTools.mockResolvedValue({
      content: "",
      tool_calls: [
        { id: "a", type: "function", function: { name: "evaluate", arguments: "{}" } },
        { id: "b", type: "function", function: { name: "evaluate", arguments: "{}" } },
      ],
    });
    chat.mockResolvedValue({ content: "ok" });
    executeAgentTool.mockImplementation(
      async (_n: string, _a: unknown, ctx: { llm: { chat: () => Promise<unknown> } }) => {
        await ctx.llm.chat();
        return { result: "done" };
      },
    );

    const config = getStrategyConfig("agent", { max_llm_calls: 4, max_iterations: 10 });
    await runResearchAgent("q", ["all"], config);

    // Turn 1: 1 reasoning call + 2 tool calls = 3. Turn 2: reasoning call = 4,
    // then the budget stops further tool calls and turns.
    expect(chatWithTools.mock.calls.length + chat.mock.calls.length).toBeLessThanOrEqual(4);
    expect(chatWithTools).toHaveBeenCalledTimes(2);
    expect(chat).toHaveBeenCalledTimes(2);
  });
});
