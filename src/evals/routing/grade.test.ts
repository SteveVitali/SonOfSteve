import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import type { RoutingConfig } from "../../server/routing/routingTypes.js";
import { expectedActions, grade, loadCases, SIDE_EFFECTS } from "./grade.js";

const here = import.meta.dirname;
const { cases } = loadCases(path.join(here, "cases.yaml"));
const config = parseYaml(
  readFileSync(path.join(here, "../../../routing-config.default.yaml"), "utf-8"),
) as RoutingConfig;

describe("routing eval cases", () => {
  it("have unique IDs and either a message or a thread that ends with a person", () => {
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
    for (const c of cases) {
      expect(!!c.message !== !!c.thread, c.id).toBe(true);
      if (c.thread) expect(c.thread.at(-1)?.bot, c.id).toBeFalsy();
    }
  });

  it("expect only actions and arguments the shipped config has", () => {
    for (const c of cases) {
      const actions = expectedActions(c);
      for (const a of actions) expect(config.actions[a]?.enabled, `${c.id}: ${a}`).toBe(true);
      const known = actions.flatMap((a) => Object.keys(config.actions[a].parameters ?? {}));
      for (const arg of Object.keys(c.args ?? {})) expect(known, `${c.id}: ${arg}`).toContain(arg);
    }
    for (const a of SIDE_EFFECTS) expect(config.actions[a], a).toBeDefined();
  });

  it("cover every enabled action", () => {
    const covered = new Set(cases.flatMap(expectedActions));
    const enabled = Object.keys(config.actions).filter((a) => config.actions[a].enabled);
    expect(enabled.filter((a) => !covered.has(a))).toEqual([]);
  });
});

describe("grade", () => {
  const cancel = { id: "x", message: "m", expect: "cancel_job", args: { task_id: "3fa2b6d4" } };

  it("matches task IDs by prefix, but not short or different ones", () => {
    const pass = (task_id: unknown) =>
      grade(cancel, { command: "cancel_job", args: { task_id } }).pass;
    expect(pass("3fa2b6d4")).toBe(true);
    expect(pass("3fa2b6d4…")).toBe(true);
    expect(pass("3fa2b6")).toBe(true);
    expect(pass("3f")).toBe(false);
    expect(pass("7c1e90ab")).toBe(false);
    expect(pass(undefined)).toBe(false);
  });

  it("flags unexpected side effects, including the right action on the wrong job", () => {
    const chat = { id: "y", message: "m", expect: "chat" };
    expect(grade(chat, { command: "create_job", args: {} })).toMatchObject({
      pass: false,
      unsafe: true,
    });
    expect(grade(chat, { command: "list_jobs", args: {} })).toMatchObject({
      pass: false,
      unsafe: false,
    });
    expect(grade(cancel, { command: "cancel_job", args: { task_id: "7c1e90ab" } }).unsafe).toBe(
      true,
    );
  });

  it("compares other arguments exactly, ignoring case and a leading @", () => {
    const recap = { id: "z", message: "m", expect: "github", args: { github_username: "octocat" } };
    const pass = (u: string) =>
      grade(recap, { command: "github", args: { github_username: u } }).pass;
    expect(pass("@Octocat")).toBe(true);
    expect(pass("octo")).toBe(false);
  });
});
