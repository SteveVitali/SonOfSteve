import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tryClaimSlotLock } from "./worktreePool.js";

describe("tryClaimSlotLock (real filesystem)", () => {
  let root: string;
  let slot: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "sos-slotlock-"));
    slot = path.join(root, "worktrees", "repo-n-1");
    mkdirSync(path.dirname(slot), { recursive: true });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("creates the lock next to the worktree, never inside it", () => {
    expect(tryClaimSlotLock(slot, "task-a")).toBe(true);
    expect(existsSync(`${slot}.lock`)).toBe(true);
    expect(existsSync(path.join(slot, ".sos-lock"))).toBe(false);
    expect(JSON.parse(readFileSync(`${slot}.lock`, "utf-8"))).toMatchObject({
      pid: process.pid,
      taskId: "task-a",
    });
  });

  it("is exclusive: a held lock can't be claimed again", () => {
    expect(tryClaimSlotLock(slot, "task-a")).toBe(true);
    expect(tryClaimSlotLock(slot, "task-b")).toBe(false);
  });

  it("respects a lock held by another live process", () => {
    writeFileSync(`${slot}.lock`, JSON.stringify({ pid: process.ppid, taskId: "other" }));
    expect(tryClaimSlotLock(slot, "task-b")).toBe(false);
    expect(JSON.parse(readFileSync(`${slot}.lock`, "utf-8")).taskId).toBe("other");
  });

  it("breaks a lock left by a dead process", () => {
    writeFileSync(`${slot}.lock`, JSON.stringify({ pid: 2 ** 22 + 12345, taskId: "crashed" }));
    expect(tryClaimSlotLock(slot, "task-c")).toBe(true);
    expect(JSON.parse(readFileSync(`${slot}.lock`, "utf-8")).taskId).toBe("task-c");
  });
});
