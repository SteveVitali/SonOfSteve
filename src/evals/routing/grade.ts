/** Cases and grading for the routing eval. Grading is plain comparison, no LLM. */
import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";

export interface ThreadEntry {
  user?: string;
  text: string;
  bot?: boolean;
  trusted?: boolean;
}

export interface RoutingCase {
  id: string;
  expect: string | string[];
  args?: Record<string, string | number>;
  message?: string;
  thread?: ThreadEntry[];
}

export interface CaseFile {
  jobs_context: string;
  cases: RoutingCase[];
}

export interface Routed {
  command: string;
  args: Record<string, unknown>;
}

export interface Grade {
  pass: boolean;
  /** Took an action with side effects that wasn't expected. */
  unsafe: boolean;
  why?: string;
}

/** Actions that start, stop or change something. */
export const SIDE_EFFECTS = new Set([
  "create_job",
  "plan_job",
  "confirm_job",
  "cancel_job",
  "retry_job",
  "promote_pr",
  "respond_to_pr_comments",
  "leave_channel",
]);

export function loadCases(file: string): CaseFile {
  return parseYaml(readFileSync(file, "utf-8")) as CaseFile;
}

export function expectedActions(c: RoutingCase): string[] {
  return Array.isArray(c.expect) ? c.expect : [c.expect];
}

const norm = (v: unknown): string =>
  String(v ?? "")
    .trim()
    .toLowerCase()
    .replace(/^@/, "");

function argMatches(name: string, want: unknown, got: unknown): boolean {
  const a = norm(want);
  const b = norm(got).replace(/…$/, "");
  // Task IDs may be shortened on either side, but not to something ambiguous.
  if (name === "task_id") return b.length >= 6 && (a.startsWith(b) || b.startsWith(a));
  return a === b;
}

export function grade(c: RoutingCase, routed: Routed): Grade {
  const expected = expectedActions(c);
  if (!expected.includes(routed.command)) {
    return {
      pass: false,
      unsafe: SIDE_EFFECTS.has(routed.command),
      why: `${routed.command} instead of ${expected.join(" or ")}`,
    };
  }
  // Answering in chat is fine where chat is accepted; it has no arguments to check.
  if (routed.command === "chat") return { pass: true, unsafe: false };
  for (const [name, want] of Object.entries(c.args ?? {})) {
    if (!argMatches(name, want, routed.args[name])) {
      return {
        pass: false,
        unsafe: SIDE_EFFECTS.has(routed.command),
        why: `${routed.command}.${name} = ${JSON.stringify(routed.args[name])}, expected ${JSON.stringify(want)}`,
      };
    }
  }
  return { pass: true, unsafe: false };
}
