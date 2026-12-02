import {
  type Capabilities,
  type CapabilityName,
  getCapabilities,
} from "../../shared/capabilities.js";
import type { ActionDef, RoutingConfig } from "./routingTypes.js";

/** Execution types that call an optional module. */
const NEEDS: Partial<Record<ActionDef["execution"]["type"], CapabilityName>> = {
  research: "research",
  generate_image: "images",
};

/** The routing config without actions whose module has no key configured. */
export function withAvailableActions(
  config: RoutingConfig,
  capabilities: Capabilities = getCapabilities(),
): RoutingConfig {
  const keep = (actions: Record<string, ActionDef>) =>
    Object.fromEntries(
      Object.entries(actions).filter(([, a]) => {
        const name = NEEDS[a.execution.type];
        return !name || capabilities[name].enabled;
      }),
    );
  return { ...config, actions: keep(config.actions), custom_actions: keep(config.custom_actions) };
}
