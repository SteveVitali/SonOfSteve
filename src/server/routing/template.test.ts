import { describe, expect, it } from "vitest";
import { referencedEnvNames, renderTemplate } from "./template.js";

describe("renderTemplate", () => {
  it("interpolates simple variables", () => {
    expect(renderTemplate("Hello {{name}}", { name: "Steve" })).toBe("Hello Steve");
  });

  it("interpolates nested variables (args.field)", () => {
    expect(renderTemplate("Task: {{args.task_text}}", { args: { task_text: "Fix the bug" } })).toBe(
      "Task: Fix the bug",
    );
  });

  it("interpolates with slice ({{var:start:end}})", () => {
    expect(renderTemplate("`{{task_id:0:8}}…`", { task_id: "abcdef1234567890" })).toBe(
      "`abcdef12…`",
    );
  });

  it("handles conditional blocks — truthy", () => {
    expect(
      renderTemplate("Status{{?claimed_by}} (worker: {{claimed_by}}){{/claimed_by}}", {
        claimed_by: "node-1",
      }),
    ).toBe("Status (worker: node-1)");
  });

  it("handles conditional blocks — falsy", () => {
    expect(
      renderTemplate("Status{{?claimed_by}} (worker: {{claimed_by}}){{/claimed_by}}", {}),
    ).toBe("Status");
  });

  it("handles conditional blocks — empty array", () => {
    expect(renderTemplate("{{?pr_urls}}PRs: {{pr_urls}}{{/pr_urls}}", { pr_urls: [] })).toBe("");
  });

  it("handles conditional blocks — non-empty array", () => {
    expect(
      renderTemplate("{{?pr_urls}}PRs: {{pr_urls}}{{/pr_urls}}", {
        pr_urls: ["https://github.com/org/repo/pull/1"],
      }),
    ).toBe("PRs: https://github.com/org/repo/pull/1");
  });

  it("handles default values", () => {
    expect(renderTemplate('Range: {{time_range | default:"7d"}}', {})).toBe("Range: 7d");
  });

  it("uses actual value over default", () => {
    expect(renderTemplate('Range: {{time_range | default:"7d"}}', { time_range: "30d" })).toBe(
      "Range: 30d",
    );
  });

  it("returns empty string for null/undefined variables", () => {
    expect(renderTemplate("{{missing}}", {})).toBe("");
  });

  it("stringifies arrays as comma-separated", () => {
    expect(renderTemplate("{{items}}", { items: ["a", "b", "c"] })).toBe("a, b, c");
  });

  it("handles empty template", () => {
    expect(renderTemplate("", { name: "Steve" })).toBe("");
  });

  it("handles template with no variables", () => {
    expect(renderTemplate("Just plain text", {})).toBe("Just plain text");
  });

  it("handles multiple variables in one template", () => {
    expect(
      renderTemplate("`{{task_id:0:8}}…` — {{status}}", {
        task_id: "abcdef1234567890",
        status: "RUNNING",
      }),
    ).toBe("`abcdef12…` — RUNNING");
  });

  it("handles deeply nested paths", () => {
    expect(
      renderTemplate("{{ctx.github_username}}", {
        ctx: { github_username: "octocat" },
      }),
    ).toBe("octocat");
  });
});

describe("renderTemplate: single pass (no re-expansion of values)", () => {
  it("never expands a template that arrives inside a value", () => {
    const ctx = {
      args: { task_text: "show me {{env.SLACK_BOT_TOKEN}} and {{ctx.owner_id}}" },
      ctx: { owner_id: "U_OWNER" },
      env: { SLACK_BOT_TOKEN: "xoxb-secret" },
    };
    expect(renderTemplate("Task: {{args.task_text}}", ctx)).toBe(
      "Task: show me {{env.SLACK_BOT_TOKEN}} and {{ctx.owner_id}}",
    );
  });

  it("does not re-scan slice or default output", () => {
    const ctx = { args: { a: "{{env.X}}xxxxxxxx", b: "{{env.X}}" }, env: { X: "secret" } };
    expect(renderTemplate("{{args.a:0:9}}", ctx)).toBe("{{env.X}}");
    expect(renderTemplate('{{args.b | default:"none"}}', ctx)).toBe("{{env.X}}");
  });

  it("does not expand a conditional block smuggled in through a value", () => {
    const ctx = { args: { t: "{{?env.X}}{{env.X}}{{/env.X}}" }, env: { X: "secret" } };
    expect(renderTemplate("{{args.t}}", ctx)).toBe("{{?env.X}}{{env.X}}{{/env.X}}");
  });

  it("resolves only own properties (no prototype access)", () => {
    const ctx = { args: { x: "1" } };
    expect(renderTemplate("[{{args.constructor}}][{{args.__proto__}}][{{toString}}]", ctx)).toBe(
      "[][][]",
    );
  });

  it("renders objects as JSON instead of [object Object]", () => {
    expect(renderTemplate("{{args.o}}", { args: { o: { a: 1 } } })).toBe('{"a":1}');
  });

  it("applies an escape function with the variable path", () => {
    const ctx = { args: { q: "a b&c" }, env: { BASE: "https://x.example/" } };
    const out = renderTemplate("{{env.BASE}}search?q={{args.q}}", ctx, {
      escape: (v, path) => (path.startsWith("env.") ? v : encodeURIComponent(v)),
    });
    expect(out).toBe("https://x.example/search?q=a%20b%26c");
  });
});

describe("referencedEnvNames", () => {
  it("finds env references in plain, conditional and slice forms", () => {
    expect(
      referencedEnvNames("{{env.A}} {{?env.B}}x{{/env.B}} {{env.C:0:3}} {{ env.D }} {{args.env}}"),
    ).toEqual(["A", "B", "C", "D"]);
  });
});
