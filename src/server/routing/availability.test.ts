import { describe, expect, it } from "vitest";
import { getCapabilities } from "../../shared/capabilities.js";
import { withAvailableActions } from "./availability.js";
import type { ActionDef, RoutingConfig } from "./routingTypes.js";

const action = (type: ActionDef["execution"]["type"]) =>
  ({ description: "d", parameters: {}, execution: { type } }) as unknown as ActionDef;

const config = {
  actions: {
    kb_search: action("research"),
    chat: action("reply"),
    create_job: action("create_job"),
  },
  custom_actions: { draw: action("generate_image") },
} as unknown as RoutingConfig;

const names = (c: RoutingConfig) => [...Object.keys(c.actions), ...Object.keys(c.custom_actions)];

describe("withAvailableActions", () => {
  it("hides actions whose module has no key", () => {
    expect(names(withAvailableActions(config, getCapabilities({})))).toEqual([
      "chat",
      "create_job",
    ]);
  });

  it("keeps everything when the keys are set", () => {
    const caps = getCapabilities({ OPENAI_API_KEY: "sk-x" });
    expect(names(withAvailableActions(config, caps))).toEqual([
      "kb_search",
      "chat",
      "create_job",
      "draw",
    ]);
  });
});
