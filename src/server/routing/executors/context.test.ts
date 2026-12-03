import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommandContext } from "../../slack/commandExecutor.js";
import type { RoutedAction } from "../../slack/messageRouter.js";
import { renderTemplate } from "../template.js";
import { chatSafeError, tplCtx } from "./context.js";

const action = { command: "x", args: {}, reply: "" } as unknown as RoutedAction;
const ctx = { userId: "U1", ownerId: "U1" } as unknown as CommandContext;

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("errors in chat replies", () => {
  it("redacts secrets and keeps the error to one capped line", () => {
    vi.stubEnv("GH_TOKEN", "gho_example_secret_value");
    const out = chatSafeError(`gh failed\nauth gho_example_secret_value\n${"y".repeat(500)}`);
    expect(out).not.toContain("gho_example_secret_value");
    expect(out).not.toContain("\n");
    expect(out.length).toBeLessThanOrEqual(301);
    expect(out.startsWith("gh failed auth [REDACTED]")).toBe(true);
  });

  it("scrubs {{error}} and {{stderr}} for every reply_error template", () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-proj-example-secret");
    const reply = renderTemplate(
      "failed: {{error}} | {{stderr}}",
      tplCtx(action, ctx, {
        error: "401 sk-proj-example-secret",
        stderr: "line one\nkey=sk-proj-example-secret",
      }),
    );
    expect(reply).not.toContain("sk-proj-example-secret");
    expect(reply).toContain("line one\nkey=[REDACTED]");
  });

  it("leaves other template values alone", () => {
    const reply = renderTemplate("{{task_id}}", tplCtx(action, ctx, { task_id: "abc\ndef" }));
    expect(reply).toBe("abc\ndef");
  });
});
