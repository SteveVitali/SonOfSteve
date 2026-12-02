import { describe, expect, it } from "vitest";
import { jobRequester, resolveDiscordOwner, resolveJobOwner, resolveSlackOwner } from "./owner.js";

describe("resolveJobOwner", () => {
  it("falls back to a fixed ID so web-only setups need no configuration", () => {
    expect(resolveJobOwner({})).toBe("owner");
  });

  it("prefers SOS_OWNER_ID, then the deprecated alias, then the platform owners", () => {
    const env = {
      SOS_OWNER_ID: "me",
      SOS_REQUESTED_BY_SLACK_USER: "U1",
      SOS_SLACK_JOB_OWNER: "U2",
      SOS_DISCORD_JOB_OWNER: "D1",
    };
    expect(resolveJobOwner(env)).toBe("me");
    expect(resolveJobOwner({ ...env, SOS_OWNER_ID: "" })).toBe("U1");
    expect(resolveJobOwner({ SOS_SLACK_JOB_OWNER: "U2", SOS_DISCORD_JOB_OWNER: "D1" })).toBe("U2");
    expect(resolveJobOwner({ SOS_DISCORD_JOB_OWNER: "D1" })).toBe("D1");
  });
});

describe("platform owners", () => {
  it("trust nobody when nothing is configured", () => {
    expect(resolveSlackOwner({})).toBe("");
    expect(resolveDiscordOwner({})).toBe("");
  });

  it("use the platform setting first, then SOS_OWNER_ID", () => {
    expect(resolveSlackOwner({ SOS_OWNER_ID: "U9" })).toBe("U9");
    expect(resolveSlackOwner({ SOS_OWNER_ID: "U9", SOS_SLACK_JOB_OWNER: "U2" })).toBe("U2");
    expect(resolveDiscordOwner({ SOS_OWNER_ID: "D9", SOS_DISCORD_JOB_OWNER: "D2" })).toBe("D2");
    // The Slack alias is not a Discord identity.
    expect(resolveDiscordOwner({ SOS_REQUESTED_BY_SLACK_USER: "U1" })).toBe("");
  });
});

describe("jobRequester", () => {
  it("prefers the chat requester over the shared queue ID", () => {
    expect(jobRequester({ requested_by: "me", slack_requester: "U5" })).toBe("U5");
    expect(jobRequester({ requested_by: "me", discord_requester: "D5" })).toBe("D5");
    expect(jobRequester({ requested_by: "me" })).toBe("me");
  });
});
