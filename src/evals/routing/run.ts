/**
 * Routing eval: how often each model picks the right action, and what it costs.
 *
 *   npm run eval:routing                      # cost estimate only, no API calls
 *   npm run eval:routing -- --run             # real calls, billed
 *   npm run eval:routing -- --run --models claude-haiku-5-5 --reps 1
 *
 * Uses the prompt, tools and message format the router uses in production,
 * with every optional module on and no knowledge or memory context.
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import { parse as parseYaml } from "yaml";
import { withAvailableActions } from "../../server/routing/availability.js";
import type { RoutingConfig } from "../../server/routing/routingTypes.js";
import { buildRoutingMessages, buildRoutingPrompt } from "../../server/slack/messageRouter.js";
import type { Capabilities } from "../../shared/capabilities.js";
import { computeTokenCost } from "../../shared/modelPricing.js";
import { grade, loadCases, type Routed, type RoutingCase } from "./grade.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../..");
const OWNER = "U1";
const MAX_TOKENS = 1024; // same as the router
/** Assumed for the estimate; the real numbers are reported after a run. */
const EST_OUTPUT_TOKENS = 200;
/** Measured on the first run: the tool schemas tokenize densely. */
const CHARS_PER_TOKEN = 2.6;
const CONCURRENCY = 4;

const on = { enabled: true };
const ALL_ON: Capabilities = { knowledge: on, research: on, memory: on, images: on };

const print = (line: string) => process.stdout.write(`${line}\n`);
const usd = (n: number) => `$${n.toFixed(n < 0.1 ? 4 : 2)}`;

function buildRequest(c: RoutingCase, config: RoutingConfig, jobsContext: string) {
  const { systemPromptTemplate, tools } = buildRoutingPrompt(config);
  const system = systemPromptTemplate
    .replace("{JOBS_CONTEXT}", jobsContext)
    .replace("{CONTEXT}", "")
    .replace("{USER_CONTEXT}", "");
  const thread = c.thread?.map((m, i) => ({
    user: m.user ?? "bot",
    text: m.text,
    ts: String(i),
    isBot: m.bot === true,
  }));
  const untrusted = new Set(c.thread?.filter((m) => m.trusted === false).map((m) => m.user));
  const messages = buildRoutingMessages(c.message ?? "", OWNER, thread, (u) => !untrusted.has(u));
  return {
    max_tokens: MAX_TOKENS,
    system,
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: {
        type: "object" as const,
        properties: t.parameters.properties,
        required: t.parameters.required,
      },
    })),
    messages: messages.map((m) => ({ role: m.role, content: m.content as string })),
  };
}

interface Sample {
  id: string;
  pass: boolean;
  unsafe: boolean;
  why?: string;
  input: number;
  output: number;
  ms: number;
  truncated: boolean;
}

/** Run `fn` over items, a few at a time. */
async function mapLimit<T, R>(items: T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return out;
}

async function main() {
  const { values } = parseArgs({
    options: {
      run: { type: "boolean", default: false },
      models: { type: "string", default: "claude-sonnet-5-5,claude-haiku-5-5" },
      reps: { type: "string", default: "3" },
      only: { type: "string" },
    },
  });
  const models = values.models.split(",").map((m) => m.trim());
  const reps = Math.max(1, Number.parseInt(values.reps, 10) || 1);
  const file = loadCases(path.join(here, "cases.yaml"));
  const cases = file.cases.filter((c) => !values.only || c.id.includes(values.only));
  const config = withAvailableActions(
    parseYaml(
      readFileSync(path.join(root, "routing-config.default.yaml"), "utf-8"),
    ) as RoutingConfig,
    ALL_ON,
  );
  const requests = cases.map((c) => ({ c, request: buildRequest(c, config, file.jobs_context) }));

  const inputTokens = requests.reduce(
    (sum, { request }) => sum + JSON.stringify(request).length / CHARS_PER_TOKEN,
    0,
  );
  print(`${cases.length} cases × ${reps} runs × ${models.length} model(s)\n`);
  let total = 0;
  for (const model of models) {
    const cost = computeTokenCost(
      model,
      inputTokens * reps,
      EST_OUTPUT_TOKENS * cases.length * reps,
    );
    total += cost ?? 0;
    const tokens = Math.round((inputTokens * reps) / 1000);
    print(
      `  ${model}: about ${tokens}K input tokens, ${cost === null ? "price unknown" : usd(cost)}`,
    );
  }
  print(`\nEstimated total: ${usd(total)}`);
  if (!values.run) {
    print("No API calls made. Add --run to run it.");
    return;
  }

  const apiKey = process.env.SOS_LLM_API_KEY || process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not set");
  const client = new Anthropic({ apiKey });

  for (const model of models) {
    const jobs = requests.flatMap((r) => Array.from({ length: reps }, () => r));
    const samples = await mapLimit(jobs, async ({ c, request }): Promise<Sample> => {
      const start = Date.now();
      const res = await client.messages.create({ model, ...request });
      const call = res.content.find((b) => b.type === "tool_use");
      const routed: Routed = call
        ? { command: call.name, args: (call.input ?? {}) as Record<string, unknown> }
        : { command: "chat", args: {} };
      const u = res.usage;
      return {
        id: c.id,
        ...grade(c, routed),
        input:
          u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
        output: u.output_tokens,
        ms: Date.now() - start,
        truncated: res.stop_reason === "max_tokens",
      };
    });

    const passed = samples.filter((s) => s.pass).length;
    const input = samples.reduce((n, s) => n + s.input, 0);
    const output = samples.reduce((n, s) => n + s.output, 0);
    const ms = samples.map((s) => s.ms).sort((a, b) => a - b);
    const cost = computeTokenCost(model, input, output);
    print(`\n${model}`);
    print(
      `  correct: ${passed}/${samples.length} (${((100 * passed) / samples.length).toFixed(1)}%)`,
    );
    print(`  unexpected side effects: ${samples.filter((s) => s.unsafe).length}`);
    print(`  cut off at ${MAX_TOKENS} tokens: ${samples.filter((s) => s.truncated).length}`);
    print(`  median latency: ${ms[Math.floor(ms.length / 2)]} ms`);
    const price =
      cost === null ? "price unknown" : `${usd(cost)} (${usd(cost / samples.length)} each)`;
    print(`  tokens: ${input} in, ${output} out; ${price}`);
    for (const c of cases) {
      const misses = samples.filter((s) => s.id === c.id && !s.pass);
      if (misses.length === 0) continue;
      const reasons = new Set(misses.map((s) => `${s.why}${s.unsafe ? " (unsafe)" : ""}`));
      print(`  ✗ ${c.id} ${misses.length}/${reps}: ${[...reasons].join("; ")}`);
    }
  }
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    process.stderr.write(`${(err as Error).message}\n`);
    process.exit(1);
  },
);
