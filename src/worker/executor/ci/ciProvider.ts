export interface CICheckResult {
  /** "error": CI status couldn't be read (gh failure, auth, network); see `summary`. */
  status: "pending" | "in_progress" | "completed" | "error";
  conclusion?: "success" | "failure" | "cancelled" | "timed_out" | "neutral";
  url?: string;
  summary?: string;
}

export interface CIProvider {
  name: string;
  pollChecks(worktreePath: string, branch: string): Promise<CICheckResult>;
  getFailureSummary(worktreePath: string, branch: string): Promise<string>;
}
