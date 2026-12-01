import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandContext } from "../slack/commandExecutor.js";
import type { RoutedAction } from "../slack/messageRouter.js";
import type { ShellExecution, WebhookExecution } from "./routingTypes.js";

vi.mock("../jobs/jobService.js", () => ({
  cancel: vi.fn(),
  confirmJob: vi.fn(),
  createJobFromSlack: vi.fn(),
  createJobFromWeb: vi.fn(),
  createRespondToCommentsJob: vi.fn(),
  findJobByTaskId: vi.fn(),
  promotePr: vi.fn(),
  queryJobs: vi.fn().mockResolvedValue({ jobs: [] }),
  retry: vi.fn(),
}));
vi.mock("../github/mongoFormatting.js", () => ({ formatInstantQueryFromMongo: vi.fn() }));
vi.mock("../github/mongoQueries.js", () => ({ executeInstantQueryFromMongo: vi.fn() }));
vi.mock("../github/recapService.js", () => ({ executeRecapInline: vi.fn() }));
vi.mock("./researchExecutor.js", () => ({ executeResearch: vi.fn() }));
vi.mock("./routingConfig.js", () => ({
  getRoutingConfig: vi.fn(() => ({ actions: {}, custom_actions: {} })),
  initRoutingConfig: vi.fn(),
}));

const { executeAction } = await import("./executors.js");

const OWNER = "U_OWNER";

function action(args: Record<string, unknown>): RoutedAction {
  return { command: "custom", args, reply: "" };
}

function ctx(userId = OWNER): CommandContext {
  return {
    userId,
    ownerId: OWNER,
    source: "slack",
    eventId: "e1",
    slack: { channelId: "C1", threadTs: "1", messageTs: "1" },
  };
}

describe("shell executor", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "sos-shell-"));
    process.env.SOS_ENABLE_SHELL_ACTIONS = "true";
    process.env.SOS_TEST_SECRET = "super-secret-value";
    process.env.SOS_TEST_ALLOWED = "allowed-value";
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    delete process.env.SOS_ENABLE_SHELL_ACTIONS;
    delete process.env.SOS_TEST_SECRET;
    delete process.env.SOS_TEST_ALLOWED;
  });

  it("is disabled unless SOS_ENABLE_SHELL_ACTIONS=true", async () => {
    delete process.env.SOS_ENABLE_SHELL_ACTIONS;
    const def: ShellExecution = { type: "shell", argv: ["echo", "hi"] };
    const res = await executeAction(action({}), ctx(), def);
    expect(res.actionTaken).toBe("shell: disabled");
  });

  it("is owner-only", async () => {
    const def: ShellExecution = { type: "shell", argv: ["echo", "hi"] };
    const res = await executeAction(action({}), ctx("U_SOMEONE_ELSE"), def);
    expect(res.actionTaken).toBe("owner_only: denied");
  });

  it("argv: each rendered value is one literal argument, no shell", async () => {
    const canary = path.join(dir, "PWNED");
    const hostile = `x; touch ${canary} $(touch ${canary}) \`touch ${canary}\``;
    const def: ShellExecution = {
      type: "shell",
      argv: [process.execPath, "-e", "process.stdout.write(process.argv[1])", "{{args.name}}"],
    };
    const res = await executeAction(action({ name: hostile }), ctx(), def);
    expect(res.actionTaken).toBe("shell: ok");
    expect(res.reply).toBe(hostile);
    expect(existsSync(canary)).toBe(false);
  });

  it("argv[0] must be a literal", async () => {
    const def: ShellExecution = { type: "shell", argv: ["{{args.prog}}", "x"] };
    const res = await executeAction(action({ prog: "/bin/sh" }), ctx(), def);
    expect(res.actionTaken).toBe("shell: invalid config");
  });

  it("command: rejects templates and passes args as SOS_ARG_* env vars", async () => {
    const bad: ShellExecution = { type: "shell", command: "echo {{args.name}}" };
    expect((await executeAction(action({ name: "x" }), ctx(), bad)).actionTaken).toBe(
      "shell: invalid config",
    );

    const canary = path.join(dir, "PWNED");
    const good: ShellExecution = { type: "shell", command: 'printf %s "$SOS_ARG_NAME"' };
    const hostile = `$(touch ${canary})`;
    const res = await executeAction(action({ name: hostile }), ctx(), good);
    expect(res.reply).toBe(hostile);
    expect(existsSync(canary)).toBe(false);
  });

  it("the child sees only allowlisted server env vars", async () => {
    const def: ShellExecution = {
      type: "shell",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion, not JS
      command: 'printf "%s|%s" "${SOS_TEST_SECRET:-unset}" "${SOS_TEST_ALLOWED:-unset}"',
      env: ["SOS_TEST_ALLOWED"],
    };
    const res = await executeAction(action({}), ctx(), def);
    expect(res.reply).toBe("unset|allowed-value");
  });

  it("templates in the reply can't read env, even with hostile output", async () => {
    const def: ShellExecution = {
      type: "shell",
      argv: ["printf", "%s", "{{args.x}}"],
      reply_template: "Out: {{stdout}} {{env.SOS_TEST_SECRET}}",
    };
    const res = await executeAction(action({ x: "{{env.SOS_TEST_SECRET}}" }), ctx(), def);
    expect(res.reply).toBe("Out: {{env.SOS_TEST_SECRET}} ");
    expect(res.reply).not.toContain("super-secret-value");
  });
});

describe("webhook executor", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset().mockResolvedValue(new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    process.env.SOS_TEST_TOKEN = "tok-123";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.SOS_TEST_TOKEN;
  });

  it("refuses env references that aren't allowlisted", async () => {
    const def: WebhookExecution = {
      type: "webhook",
      url: "https://hooks.example/x",
      headers: { Authorization: "Bearer {{env.SOS_TEST_TOKEN}}" },
    };
    const res = await executeAction(action({}), ctx(), def);
    expect(res.actionTaken).toBe("webhook: failed");
    expect(res.reply).toContain("env.SOS_TEST_TOKEN");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses allowlisted env, URL-encodes args, renders body leaves safely", async () => {
    const def: WebhookExecution = {
      type: "webhook",
      url: "https://hooks.example/search?q={{args.q}}",
      env: ["SOS_TEST_TOKEN"],
      headers: { Authorization: "Bearer {{env.SOS_TEST_TOKEN}}", "X-Note": "{{args.note}}" },
      body: { text: "{{args.q}}", nested: ["{{ctx.user_id}}"] },
    };
    const res = await executeAction(
      action({ q: 'a&b=c"}', note: "line1\r\nX-Evil: 1" }),
      ctx(),
      def,
    );
    expect(res.actionTaken).toBe("webhook: ok");

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://hooks.example/search?q=a%26b%3Dc%22%7D");
    expect(init.headers.Authorization).toBe("Bearer tok-123");
    expect(init.headers["X-Note"]).toBe("line1X-Evil: 1");
    expect(JSON.parse(init.body)).toEqual({ text: 'a&b=c"}', nested: [OWNER] });
  });

  it("is owner-only", async () => {
    const def: WebhookExecution = { type: "webhook", url: "https://hooks.example/x" };
    const res = await executeAction(action({}), ctx("U_OTHER"), def);
    expect(res.actionTaken).toBe("owner_only: denied");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
