import { readFileSync } from "node:fs";

/** The shipped default; the only copy of it. */
const DEFAULT_CONFIG = new URL("../../../routing-config.default.yaml", import.meta.url);

/**
 * The default routing-config.yaml content, used when no config file exists yet
 * and to add built-in actions that are missing from an existing one.
 */
export function generateDefaultConfig(): string {
  return readFileSync(DEFAULT_CONFIG, "utf-8");
}
