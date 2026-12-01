import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { createLogger } from "../../shared/logger.js";
import { withRepoLock } from "./repoLock.js";
import type { RepoEntry } from "./repoRegistry.js";
import { assertSafeRef, git } from "./safeExec.js";

/** Lockfiles used to live inside the worktree, where `git clean` deleted them and `git add -A` could commit them. */
const LEGACY_LOCKFILE_NAME = ".sos-lock";

interface LockInfo {
  pid: number;
  taskId: string;
  acquiredAt: string;
}

/** Check whether a process with the given PID is still running. */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0); // signal 0 = existence check, no actual signal sent
    return true;
  } catch (err: unknown) {
    // EPERM = process exists but we lack permission to signal it → still alive
    if ((err as { code?: string }).code === "EPERM") return true;
    // ESRCH = no such process → dead
    return false;
  }
}

/**
 * A slot's lockfile sits next to its worktree directory (".../worktrees/<slot>.lock"),
 * outside the checkout, so git never sees, cleans or commits it.
 */
function lockPathFor(worktreePath: string): string {
  return `${worktreePath}.lock`;
}

function readLockfile(worktreePath: string): LockInfo | null {
  const lockPath = lockPathFor(worktreePath);
  if (!existsSync(lockPath)) return null;
  try {
    return JSON.parse(readFileSync(lockPath, "utf-8")) as LockInfo;
  } catch {
    return null;
  }
}

function removeLockfile(worktreePath: string): void {
  for (const p of [lockPathFor(worktreePath), path.join(worktreePath, LEGACY_LOCKFILE_NAME)]) {
    try {
      unlinkSync(p);
    } catch {
      /* may not exist */
    }
  }
}

/**
 * Atomically claim a slot across processes: create the lockfile with O_EXCL
 * ("wx") *before* touching the worktree. A lock left by a dead process is
 * broken by renaming it aside (atomic), re-checked, and the claim retried
 * once. Returns false if a live process (or another claim) holds it.
 */
export function tryClaimSlotLock(worktreePath: string, taskId: string): boolean {
  const lockPath = lockPathFor(worktreePath);
  mkdirSync(path.dirname(lockPath), { recursive: true });
  const info: LockInfo = { pid: process.pid, taskId, acquiredAt: new Date().toISOString() };
  const create = (): boolean => {
    try {
      writeFileSync(lockPath, JSON.stringify(info), { encoding: "utf-8", flag: "wx" });
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw err;
    }
  };
  if (create()) return true;

  const holder = readLockfile(worktreePath);
  if (holder && isProcessAlive(holder.pid) && holder.pid !== process.pid) return false;
  if (holder && holder.pid === process.pid) {
    // Our own process holds it (e.g. another loop in this worker): not free.
    return false;
  }

  // Stale (dead process or unreadable): move it aside atomically. If a racing
  // process already replaced it with a live lock, put that one back and back off.
  const tombstone = `${lockPath}.stale-${process.pid}-${Date.now()}`;
  try {
    renameSync(lockPath, tombstone);
  } catch {
    return false; // someone else broke or re-took it first
  }
  try {
    const moved = JSON.parse(readFileSync(tombstone, "utf-8")) as LockInfo;
    if (isProcessAlive(moved.pid) && moved.pid !== holder?.pid) {
      renameSync(tombstone, lockPath);
      return false;
    }
  } catch {
    /* unreadable: treat as stale */
  }
  try {
    unlinkSync(tombstone);
  } catch {
    /* ignore */
  }
  log.warn("Broke stale worktree slot lock", { lockPath, stalePid: holder?.pid });
  return create();
}

const log = createLogger("worker:worktreePool");

/** Canonical local branch name for a worktree slot at rest. Never pushed to remote. */
/** The repo's default branch, validated before it reaches git. */
function defaultBranch(repo: RepoEntry): string {
  return assertSafeRef(repo.default_branch, "default branch");
}

function baseBranchName(slotName: string): string {
  return `worktree/${slotName}-base`;
}

export interface WorktreeSlot {
  slotName: string; // e.g. "son-of-steve-n-1"
  slotIndex: number; // 1-based
  worktreePath: string; // absolute path on disk
  repoId: string;
}

interface SlotState {
  slot: WorktreeSlot;
  inUse: boolean;
  taskId?: string;
  /** Repo entry — set on acquire, used by release for cleanup. */
  repo?: RepoEntry;
  /** Path to the bare clone — set on acquire, used by release for fetch. */
  clonePath?: string;
  /** The feature branch checked out during the job — deleted on release. */
  currentBranch?: string;
}

/**
 * In-process worktree pool. Manages a fixed set of reusable worktree
 * slots per repo. All workers in this Node.js process share the pool.
 */
class WorktreePoolImpl {
  // repoId -> slot states
  private slots = new Map<string, SlotState[]>();
  private workspaceRoot = "";

  init(workspaceRoot: string) {
    this.workspaceRoot = workspaceRoot;
    log.info("WorktreePool initialized", { workspaceRoot });
  }

  /**
   * Try to acquire a worktree slot for the given repo.
   * Returns the slot info or null if all slots are occupied and max is reached.
   */
  async acquire(
    repo: RepoEntry,
    clonePath: string,
    taskId: string,
    branch: string,
  ): Promise<WorktreeSlot | null> {
    const states = this.getOrCreateStates(repo, clonePath);

    // Reconcile in-memory state with on-disk lockfiles (handles restarts / multi-process)
    this.reconcileLocks(states);

    // 1) Find a free existing slot (claimed on disk first, so two worker
    //    processes can never reset the same worktree at once)
    for (const state of states) {
      if (!state.inUse && this.claim(state, taskId)) {
        log.info("Acquired existing worktree slot", {
          slot: state.slot.slotName,
          taskId,
        });
        try {
          await this.resetWorktree(state.slot, repo, clonePath, branch);
        } catch (err) {
          // Roll back the reservation so the slot isn't permanently leaked
          this.unclaim(state);
          throw err;
        }
        state.repo = repo;
        state.clonePath = clonePath;
        state.currentBranch = branch;
        return state.slot;
      }
    }

    // 2) All occupied — can we create a new one?
    const newSlot = this.claimNewSlot(repo, states, taskId);
    if (newSlot === "existing") return this.acquire(repo, clonePath, taskId, branch);
    if (newSlot) {
      let slot: WorktreeSlot;
      try {
        slot = this.createSlot(repo, clonePath, newSlot.index, branch);
      } catch (err) {
        removeLockfile(newSlot.worktreePath);
        throw err;
      }
      const state: SlotState = {
        slot,
        inUse: true,
        taskId,
        repo,
        clonePath,
        currentBranch: branch,
      };
      states.push(state);
      log.info("Created new worktree slot", {
        slot: slot.slotName,
        taskId,
        total: states.length,
        max: repo.max_worktrees,
      });
      return slot;
    }

    // 3) All occupied and at max
    log.info("No worktree slots available", {
      repoId: repo.id,
      inUse: states.filter((s) => s.inUse).length,
      max: repo.max_worktrees,
      taskId,
    });
    return null;
  }

  /**
   * Acquire a slot and check out an existing remote branch (e.g. for respond_to_pr_comments).
   * Unlike acquire(), this does NOT create a new branch — it checks out an existing one.
   */
  async acquireExistingBranch(
    repo: RepoEntry,
    clonePath: string,
    taskId: string,
    remoteBranch: string,
  ): Promise<WorktreeSlot | null> {
    const states = this.getOrCreateStates(repo, clonePath);
    this.reconcileLocks(states);

    // Find a free slot (claimed on disk first)
    for (const state of states) {
      if (!state.inUse && this.claim(state, taskId)) {
        log.info("Acquired existing worktree slot for existing branch", {
          slot: state.slot.slotName,
          taskId,
          branch: remoteBranch,
        });
        try {
          await this.resetWorktreeToRemoteBranch(state.slot, repo, clonePath, remoteBranch);
        } catch (err) {
          // Roll back the reservation so the slot isn't permanently leaked
          this.unclaim(state);
          throw err;
        }
        state.repo = repo;
        state.clonePath = clonePath;
        state.currentBranch = remoteBranch;
        return state.slot;
      }
    }

    // Create new slot if room
    const newSlot = this.claimNewSlot(repo, states, taskId);
    if (newSlot === "existing") {
      return this.acquireExistingBranch(repo, clonePath, taskId, remoteBranch);
    }
    if (newSlot) {
      let slot: WorktreeSlot;
      try {
        slot = await this.createSlotForExistingBranch(repo, clonePath, newSlot.index, remoteBranch);
      } catch (err) {
        removeLockfile(newSlot.worktreePath);
        throw err;
      }
      const state: SlotState = {
        slot,
        inUse: true,
        taskId,
        repo,
        clonePath,
        currentBranch: remoteBranch,
      };
      states.push(state);
      log.info("Created new worktree slot for existing branch", {
        slot: slot.slotName,
        taskId,
        branch: remoteBranch,
      });
      return slot;
    }

    log.info("No worktree slots available", {
      repoId: repo.id,
      inUse: states.filter((s) => s.inUse).length,
      max: repo.max_worktrees,
      taskId,
    });
    return null;
  }

  /**
   * Release a worktree slot back to the pool.
   * Parks the worktree on its base branch with latest main so the feature
   * branch is freed for checkout from other repos.
   */
  async release(repoId: string, slotName: string): Promise<void> {
    const states = this.slots.get(repoId);
    if (!states) return;
    const state = states.find((s) => s.slot.slotName === slotName);
    if (!state) return;

    log.info("Releasing worktree slot", {
      slot: slotName,
      taskId: state.taskId,
    });
    removeLockfile(state.slot.worktreePath);

    // Best-effort: park the worktree on its base branch with latest main
    if (state.repo && state.clonePath) {
      try {
        await this.parkOnBaseBranch(state.slot, state.repo, state.clonePath, state.currentBranch);
      } catch (err: unknown) {
        log.warn("Failed to park worktree on base branch during release", {
          slot: slotName,
          error: (err as Error).message,
        });
      }
    }

    state.inUse = false;
    state.taskId = undefined;
    state.currentBranch = undefined;
  }

  /**
   * Check if a specific slot is in use (for diagnostics).
   */
  isInUse(repoId: string, slotName: string): boolean {
    const states = this.slots.get(repoId);
    if (!states) return false;
    return states.find((s) => s.slot.slotName === slotName)?.inUse ?? false;
  }

  // --- Internal ---

  /** Reserve a known slot in memory and on disk. False if another process has it. */
  private claim(state: SlotState, taskId: string): boolean {
    if (!tryClaimSlotLock(state.slot.worktreePath, taskId)) {
      const holder = readLockfile(state.slot.worktreePath);
      state.inUse = true; // held elsewhere; reconcileLocks frees it when that process dies
      state.taskId = holder?.taskId;
      return false;
    }
    state.inUse = true;
    state.taskId = taskId;
    return true;
  }

  private unclaim(state: SlotState): void {
    removeLockfile(state.slot.worktreePath);
    state.inUse = false;
    state.taskId = undefined;
  }

  /**
   * Claim the lock for the lowest unused slot index below max_worktrees.
   * Returns "existing" if another process created that slot's directory in the
   * meantime (it's then registered, and the caller retries as a reuse).
   */
  private claimNewSlot(
    repo: RepoEntry,
    states: SlotState[],
    taskId: string,
  ): { index: number; worktreePath: string } | "existing" | null {
    const known = new Set(states.map((s) => s.slot.slotIndex));
    for (let index = 1; index <= repo.max_worktrees; index++) {
      if (known.has(index)) continue;
      const slotName = `${repo.id}-n-${index}`;
      const worktreePath = path.join(this.workspaceRoot, "worktrees", slotName);
      if (existsSync(worktreePath)) {
        states.push({
          slot: { slotName, slotIndex: index, worktreePath, repoId: repo.id },
          inUse: false,
        });
        return "existing";
      }
      if (tryClaimSlotLock(worktreePath, taskId)) return { index, worktreePath };
    }
    return null;
  }

  /**
   * Reconcile in-memory slot states with on-disk lockfiles.
   * Handles cases where another process holds a slot (lockfile exists, PID alive)
   * or a previous process crashed (lockfile exists, PID dead → stale, clean up).
   */
  private reconcileLocks(states: SlotState[]): void {
    for (const state of states) {
      // Legacy in-worktree lockfile: never authoritative now; remove it so it
      // can't end up committed.
      try {
        unlinkSync(path.join(state.slot.worktreePath, LEGACY_LOCKFILE_NAME));
      } catch {
        /* usually absent */
      }
      const lock = readLockfile(state.slot.worktreePath);
      if (lock) {
        if (lock.pid === process.pid) {
          // Our own lock — trust in-memory state
          continue;
        }
        if (isProcessAlive(lock.pid)) {
          // Another live process holds this slot
          if (!state.inUse) {
            log.warn("Slot locked by another process, marking in-use", {
              slot: state.slot.slotName,
              lockPid: lock.pid,
              lockTaskId: lock.taskId,
            });
            state.inUse = true;
            state.taskId = lock.taskId;
          }
        } else {
          // Stale lockfile from a dead process — clean up
          log.warn("Removing stale lockfile from dead process", {
            slot: state.slot.slotName,
            stalePid: lock.pid,
            staleTaskId: lock.taskId,
          });
          removeLockfile(state.slot.worktreePath);
          state.inUse = false;
          state.taskId = undefined;
        }
      } else if (state.inUse && state.taskId) {
        // In-memory says in-use but no lockfile — could mean the slot was released
        // externally or the lockfile was manually removed. Trust the absence.
        // (This branch is mostly a safety net; normal release removes both.)
      }
    }
  }

  private getOrCreateStates(repo: RepoEntry, _clonePath: string): SlotState[] {
    let states = this.slots.get(repo.id);
    if (states) return states;

    // Discover existing worktree directories on disk
    states = [];
    const worktreeDir = path.join(this.workspaceRoot, "worktrees");
    if (existsSync(worktreeDir)) {
      const prefix = `${repo.id}-n-`;
      const entries = readdirSync(worktreeDir).filter(
        (e) => e.startsWith(prefix) && /^\d+$/.test(e.slice(prefix.length)),
      );
      entries.sort(); // ensure deterministic order
      for (const entry of entries) {
        const idxStr = entry.slice(prefix.length);
        const idx = parseInt(idxStr, 10);
        if (!Number.isNaN(idx)) {
          const worktreePath = path.join(worktreeDir, entry);
          states.push({
            slot: {
              slotName: entry,
              slotIndex: idx,
              worktreePath,
              repoId: repo.id,
            },
            inUse: false,
          });
        }
      }
    }
    this.slots.set(repo.id, states);
    log.info("Discovered existing worktree slots", {
      repoId: repo.id,
      count: states.length,
    });
    return states;
  }

  private createSlot(
    repo: RepoEntry,
    clonePath: string,
    slotIndex: number,
    branch: string,
  ): WorktreeSlot {
    const slotName = `${repo.id}-n-${slotIndex}`;
    const worktreePath = path.join(this.workspaceRoot, "worktrees", slotName);
    const base = baseBranchName(slotName);

    mkdirSync(path.dirname(worktreePath), { recursive: true });

    // Prune stale worktree references before adding
    this.gitExec(["worktree", "prune"], clonePath);

    log.info("Creating worktree slot", { slotName, worktreePath, branch, baseBranch: base });
    this.addWorktree(clonePath, worktreePath, base, repo);

    // Create the feature branch from the base
    this.gitExec(["checkout", "-b", assertSafeRef(branch)], worktreePath);

    return { slotName, slotIndex, worktreePath, repoId: repo.id };
  }

  private async createSlotForExistingBranch(
    repo: RepoEntry,
    clonePath: string,
    slotIndex: number,
    remoteBranch: string,
  ): Promise<WorktreeSlot> {
    const slotName = `${repo.id}-n-${slotIndex}`;
    const worktreePath = path.join(this.workspaceRoot, "worktrees", slotName);
    const base = baseBranchName(slotName);

    mkdirSync(path.dirname(worktreePath), { recursive: true });
    if (existsSync(worktreePath)) {
      log.info("Removing stale worktree directory", { worktreePath });
      rmSync(worktreePath, { recursive: true, force: true });
    }
    this.gitExec(["worktree", "prune"], clonePath);

    // Fetch the remote branch (serialized per-repo)
    await this.fetchUnderLock(repo.id, ["fetch", "origin", assertSafeRef(remoteBranch)], clonePath);
    log.info("Creating worktree slot for existing branch", {
      slotName,
      worktreePath,
      remoteBranch,
      baseBranch: base,
    });

    // Create worktree on base branch, then checkout the remote branch
    this.addWorktree(clonePath, worktreePath, base, repo);
    this.gitExec(["checkout", "-B", remoteBranch, `origin/${remoteBranch}`], worktreePath);

    return { slotName, slotIndex, worktreePath, repoId: repo.id };
  }

  private async resetWorktreeToRemoteBranch(
    slot: WorktreeSlot,
    repo: RepoEntry,
    clonePath: string,
    remoteBranch: string,
  ): Promise<void> {
    const { worktreePath } = slot;
    const base = baseBranchName(slot.slotName);

    // Fetch the remote branch and default branch (serialized per-repo)
    await this.fetchUnderLock(
      repo.id,
      ["fetch", "origin", assertSafeRef(remoteBranch), defaultBranch(repo)],
      clonePath,
    );

    if (!existsSync(worktreePath)) {
      log.info("Worktree dir missing, recreating for existing branch", { slot: slot.slotName });
      this.gitExec(["worktree", "prune"], clonePath);
      mkdirSync(path.dirname(worktreePath), { recursive: true });
      this.addWorktree(clonePath, worktreePath, base, repo);
      this.gitExec(["checkout", "-B", remoteBranch, `origin/${remoteBranch}`], worktreePath);
      return;
    }

    log.info("Resetting worktree to existing remote branch", {
      slot: slot.slotName,
      branch: remoteBranch,
    });

    this.gitExec(["reset", "--hard", "HEAD"], worktreePath);

    // Ensure base branch exists and is up to date
    this.gitExec(["checkout", "-B", base, `origin/${defaultBranch(repo)}`], worktreePath);

    if (repo.clean_mode === "full") {
      this.gitExec(["clean", "-fdx"], worktreePath);
    } else {
      this.gitExec(["clean", "-fd"], worktreePath);
    }

    // Check out the existing remote branch
    try {
      this.gitExec(["branch", "-D", assertSafeRef(remoteBranch)], worktreePath);
    } catch {
      /* branch may not exist locally */
    }
    this.gitExec(["checkout", "-b", remoteBranch, `origin/${remoteBranch}`], worktreePath);
  }

  private async resetWorktree(
    slot: WorktreeSlot,
    repo: RepoEntry,
    clonePath: string,
    branch: string,
  ): Promise<void> {
    const { worktreePath } = slot;
    const base = baseBranchName(slot.slotName);

    // Fetch latest default branch (serialized per-repo)
    await this.fetchUnderLock(repo.id, ["fetch", "origin", defaultBranch(repo)], clonePath);

    if (!existsSync(worktreePath)) {
      log.info("Worktree dir missing, recreating", { slot: slot.slotName });
      this.gitExec(["worktree", "prune"], clonePath);
      mkdirSync(path.dirname(worktreePath), { recursive: true });
      this.addWorktree(clonePath, worktreePath, base, repo);
      this.gitExec(["checkout", "-b", assertSafeRef(branch)], worktreePath);
      return;
    }

    log.info("Resetting worktree slot", { slot: slot.slotName, branch });

    // Reset first to clear modified tracked files (e.g. package-lock.json from npm install)
    this.gitExec(["reset", "--hard", "HEAD"], worktreePath);

    // Ensure base branch exists and is up to date with latest main
    this.gitExec(["checkout", "-B", base, `origin/${defaultBranch(repo)}`], worktreePath);

    // Clean working tree
    if (repo.clean_mode === "full") {
      this.gitExec(["clean", "-fdx"], worktreePath);
    } else {
      this.gitExec(["clean", "-fd"], worktreePath);
    }

    // Delete old local branch if it exists, then create fresh feature branch
    try {
      this.gitExec(["branch", "-D", assertSafeRef(branch)], worktreePath);
    } catch {
      /* branch may not exist */
    }

    this.gitExec(["checkout", "-b", assertSafeRef(branch)], worktreePath);
  }

  /**
   * Park the worktree on its base branch with latest main.
   * Deletes the feature branch so it can be checked out from other repos.
   */
  private async parkOnBaseBranch(
    slot: WorktreeSlot,
    repo: RepoEntry,
    clonePath: string,
    featureBranch?: string,
  ): Promise<void> {
    const { worktreePath } = slot;
    if (!existsSync(worktreePath)) return;

    const base = baseBranchName(slot.slotName);

    // Fetch latest default branch (serialized per-repo)
    await this.fetchUnderLock(repo.id, ["fetch", "origin", defaultBranch(repo)], clonePath);

    // Clean working tree
    this.gitExec(["reset", "--hard", "HEAD"], worktreePath);
    if (repo.clean_mode === "full") {
      this.gitExec(["clean", "-fdx"], worktreePath);
    } else {
      this.gitExec(["clean", "-fd"], worktreePath);
    }

    // Checkout base branch (create if needed), reset to latest main
    this.gitExec(["checkout", "-B", base, `origin/${defaultBranch(repo)}`], worktreePath);

    // Delete the feature branch so it can be checked out from the main repo
    if (featureBranch) {
      try {
        this.gitExec(["branch", "-D", assertSafeRef(featureBranch)], worktreePath);
      } catch {
        /* branch may not exist locally */
      }
    }

    log.info("Parked worktree on base branch", {
      slot: slot.slotName,
      baseBranch: base,
      deletedBranch: featureBranch,
    });
  }

  private gitExec(args: string[], cwd: string): string {
    return git(args, { cwd, timeoutMs: 120_000 });
  }

  /**
   * Add a worktree at `worktreePath` on base branch `base`, reset to the latest
   * default branch. `-B` (not `-b`) so a base branch left behind by an earlier
   * slot is reused instead of failing every later recreation.
   */
  private addWorktree(
    clonePath: string,
    worktreePath: string,
    base: string,
    repo: RepoEntry,
  ): void {
    this.gitExec(
      ["worktree", "add", "-B", base, worktreePath, `origin/${defaultBranch(repo)}`],
      clonePath,
    );
  }

  /** Run a git fetch command while holding the per-repo lock. */
  private async fetchUnderLock(repoId: string, args: string[], cwd: string): Promise<string> {
    return withRepoLock(repoId, () => this.gitExec(args, cwd));
  }
}

// Singleton instance shared across all worker loops in this process
export const worktreePool = new WorktreePoolImpl();
