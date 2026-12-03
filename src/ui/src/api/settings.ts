/** Identity, capabilities, users, PR stats, the repo registry, and routing and model config. */
import { request } from "./client.js";

export type CapabilityName = "knowledge" | "research" | "memory" | "images";

export async function getCapabilities(): Promise<{
  capabilities: Record<CapabilityName, { enabled: boolean; reason?: string }>;
}> {
  return request("GET", "/capabilities");
}

export async function getIdentity(): Promise<{ jobOwner: string }> {
  return request("GET", "/identity");
}

export async function getUsers(): Promise<{ users: string[] }> {
  return request("GET", "/users");
}

export interface SlackUser {
  id: string;
  displayName: string;
  realName: string;
  avatar?: string;
}

export async function resolveSlackUsers(userIds: string[]): Promise<Record<string, SlackUser>> {
  if (userIds.length === 0) return {};
  const res = await request<{ users: Record<string, SlackUser> }>("POST", "/slack/users", {
    user_ids: userIds,
  });
  return res.users;
}

export interface PrCommentStats {
  total_comments: number;
  total_threads: number;
  unresolved_threads: number;
  unaddressed_threads: number;
}

export async function fetchPrStats(urls: string[]): Promise<Record<string, PrCommentStats>> {
  if (urls.length === 0) return {};
  const res = await request<{ stats: Record<string, PrCommentStats> }>("POST", "/prs/stats", {
    urls,
  });
  return res.stats;
}

export interface RepoConfig {
  clone: string;
  default_branch?: string;
  max_worktrees?: number;
  clean_mode?: "light" | "full";
  detect?: { keywords?: string[] };
  commands?: {
    lint?: string[];
    test_fast?: string[];
    test_full?: string[];
  };
  pr?: {
    reviewers_default?: string[];
    draft_by_default?: boolean;
  };
  ci?: {
    provider?: string;
  };
}

export interface RegistryData {
  repos: Record<string, RepoConfig>;
}

export async function getRegistry(): Promise<{ registry: RegistryData; path: string }> {
  return request("GET", "/registry");
}

export async function saveRegistry(registry: RegistryData): Promise<{ ok: boolean }> {
  return request("PUT", "/registry", { registry });
}

// --- Routing Config ---

// biome-ignore lint/suspicious/noExplicitAny: dynamic config type
export async function getRoutingConfig(): Promise<{ config: any; path: string }> {
  return request("GET", "/routing-config");
}

// biome-ignore lint/suspicious/noExplicitAny: dynamic config type
export async function saveRoutingConfig(config: any): Promise<{ ok: boolean }> {
  return request("PUT", "/routing-config", { config });
}

export async function reloadRoutingConfig(): Promise<{ ok: boolean }> {
  return request("POST", "/routing-config/reload");
}

// --- Model Config ---

export interface ModelRoleInfo {
  model: string;
  description: string;
  envVar: string;
  default: string;
  fileOverride?: string;
  envOverride?: string;
  source: "default" | "file" | "env";
}

export interface ProviderSettings {
  provider?: string;
  base_url?: string;
  api_key?: string;
}

export interface ProviderResolved {
  provider: string;
  base_url: string;
  api_key_set: boolean;
  source: { provider: string; base_url: string; api_key: string };
}

export interface ModelConfigResponse {
  models: Record<string, ModelRoleInfo>;
  overrides: Record<string, string>;
  path: string;
  provider?: ProviderSettings;
  providerResolved?: ProviderResolved;
}

export async function getModelConfig(): Promise<ModelConfigResponse> {
  return request("GET", "/model-config");
}

export async function saveModelConfig(
  overrides: Record<string, string>,
  provider?: ProviderSettings,
): Promise<{ ok: boolean; models: Record<string, ModelRoleInfo> }> {
  return request("PUT", "/model-config", { overrides, provider });
}

export async function reloadModelConfig(): Promise<{
  ok: boolean;
  models: Record<string, ModelRoleInfo>;
}> {
  return request("POST", "/model-config/reload");
}

export interface AvailableModelsResponse {
  models: string[];
  imageModels?: string[];
  provider: string;
  message?: string;
  error?: string;
}

export async function fetchAvailableModels(): Promise<AvailableModelsResponse> {
  return request("GET", "/available-models");
}

export interface WorktreeSlotStatus {
  slotName: string;
  inUse: boolean;
  taskId?: string;
  acquiredAt?: string;
}

export async function getWorktreeStatus(): Promise<Record<string, WorktreeSlotStatus[]>> {
  const res = await request<{ worktrees: Record<string, WorktreeSlotStatus[]> }>(
    "GET",
    "/worktrees",
  );
  return res.worktrees;
}
