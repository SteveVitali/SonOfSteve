import { describe, expect, it } from "vitest";
import { loadMemoryConfig } from "./memoryConfig.js";
import { sanitizeMemoryConfigUpdates } from "./memoryConfigStore.js";
import {
  memoryOwnerForJob,
  ownerIds,
  primaryOwnerId,
  resolveRequestedOwner,
  WEB_ONLY_OWNER,
} from "./memoryOwner.js";

describe("memory owner", () => {
  const both = { slackJobOwner: "U1", discordJobOwner: "D1" };

  it("lists the owner's IDs, Slack first", () => {
    expect(ownerIds(both)).toEqual(["U1", "D1"]);
    expect(primaryOwnerId(both)).toBe("U1");
    expect(primaryOwnerId({ slackJobOwner: "", discordJobOwner: "D1" })).toBe("D1");
    expect(primaryOwnerId({ slackJobOwner: "", discordJobOwner: "" })).toBe(WEB_ONLY_OWNER);
  });

  it("only lets a request pick among the owner's IDs", () => {
    expect(resolveRequestedOwner(undefined, both)).toBe("U1");
    expect(resolveRequestedOwner("", both)).toBe("U1");
    expect(resolveRequestedOwner("D1", both)).toBe("D1");
    expect(resolveRequestedOwner("global", both)).toBeNull();
    expect(resolveRequestedOwner(["U1"], both)).toBeNull();
  });
});

describe("memoryOwnerForJob", () => {
  const config = { slackJobOwner: "U1", discordJobOwner: "D1", jobOwner: "me" };

  it("maps the queue's ID to the ID memories are stored under", () => {
    expect(memoryOwnerForJob("me", config)).toBe("U1");
    expect(
      memoryOwnerForJob("owner", { slackJobOwner: "", discordJobOwner: "", jobOwner: "owner" }),
    ).toBe(WEB_ONLY_OWNER);
  });

  it("keeps a chat requester's own ID, so allowed users don't read the owner's memory", () => {
    expect(memoryOwnerForJob("D1", config)).toBe("D1");
    expect(memoryOwnerForJob("UALLOWED", config)).toBe("UALLOWED");
  });
});

describe("sanitizeMemoryConfigUpdates", () => {
  const base = loadMemoryConfig();

  it("keeps known keys with matching types", () => {
    expect(
      sanitizeMemoryConfigUpdates(
        { enabled: false, retrieval_max_memories: 4, extraction_skip_actions: ["no_op", "chat"] },
        base,
      ),
    ).toEqual({
      enabled: false,
      retrieval_max_memories: 4,
      extraction_skip_actions: ["no_op", "chat"],
    });
  });

  it("drops unknown keys, wrong types, negatives and non-objects", () => {
    expect(
      sanitizeMemoryConfigUpdates(
        {
          bogus: 1,
          enabled: "false",
          retrieval_max_memories: -5,
          weight_recency: Number.NaN,
          extraction_skip_actions: [1, 2],
          __proto__: { polluted: true },
        },
        base,
      ),
    ).toEqual({});
    expect(sanitizeMemoryConfigUpdates(null, base)).toEqual({});
    expect(sanitizeMemoryConfigUpdates([1], base)).toEqual({});
  });
});
