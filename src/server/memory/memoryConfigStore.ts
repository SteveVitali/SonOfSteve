/**
 * Effective memory configuration: env defaults (memoryConfig.ts) merged with
 * overrides saved from the web UI in MongoDB. Overrides are validated against
 * the default config's keys and value types.
 */
import type { MemoryConfig } from "../../shared/memoryTypes.js";
import { getDb } from "../mongo.js";
import { loadMemoryConfig } from "./memoryConfig.js";

/** Memory config collection name in MongoDB for persisted overrides. */
export const MEMORY_CONFIG_COLLECTION = "memory_config";

/** One document, `_id: "config"`, holding the overrides. */
function configCollection() {
  return getDb().collection<{ _id: string } & Record<string, unknown>>(MEMORY_CONFIG_COLLECTION);
}

/**
 * Keep only keys that exist in the default config with a value of the same
 * type (arrays must be string arrays). Unknown or mistyped keys are dropped.
 */
export function sanitizeMemoryConfigUpdates(
  updates: unknown,
  base: MemoryConfig = loadMemoryConfig(),
): Partial<MemoryConfig> {
  if (!updates || typeof updates !== "object" || Array.isArray(updates)) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(updates as Record<string, unknown>)) {
    if (!Object.hasOwn(base, key)) continue;
    const expected = (base as unknown as Record<string, unknown>)[key];
    if (Array.isArray(expected)) {
      if (Array.isArray(value) && value.every((v) => typeof v === "string")) out[key] = value;
    } else if (typeof expected === "number") {
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) out[key] = value;
    } else if (typeof value === typeof expected) {
      out[key] = value;
    }
  }
  return out as Partial<MemoryConfig>;
}

/** Load env defaults merged with valid persisted overrides. */
export async function loadEffectiveMemoryConfig(): Promise<MemoryConfig> {
  const base = loadMemoryConfig();
  try {
    const doc = await configCollection().findOne({ _id: "config" });
    if (doc) {
      const { _id, ...overrides } = doc;
      return { ...base, ...sanitizeMemoryConfigUpdates(overrides, base) };
    }
  } catch {
    // Fall through to base config if DB read fails
  }
  return base;
}

/** Validate and persist overrides; returns the new effective config. */
export async function saveMemoryConfigOverrides(updates: unknown): Promise<MemoryConfig> {
  const clean = sanitizeMemoryConfigUpdates(updates);
  if (Object.keys(clean).length > 0) {
    await configCollection().updateOne({ _id: "config" }, { $set: clean }, { upsert: true });
  }
  return loadEffectiveMemoryConfig();
}

/**
 * Remove every persisted override; returns the env-default config. Saving `{}`
 * can't do this, because saving only ever adds keys.
 */
export async function resetMemoryConfigOverrides(): Promise<MemoryConfig> {
  await configCollection().deleteOne({ _id: "config" });
  return loadEffectiveMemoryConfig();
}
