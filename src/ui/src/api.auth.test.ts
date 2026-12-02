import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkToken, getIdentity, SIGNED_OUT_EVENT } from "./api.js";

const answer = (status: number, body: unknown) =>
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status })));

describe("token handling", () => {
  let store: Map<string, string>;
  let events: string[];

  beforeEach(() => {
    store = new Map([["sos_token", "t"]]);
    events = [];
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      removeItem: (k: string) => store.delete(k),
    });
    vi.stubGlobal("window", { dispatchEvent: (e: Event) => events.push(e.type) });
  });

  afterEach(() => vi.unstubAllGlobals());

  it("signs out when the server rejects the token", async () => {
    answer(403, { error: "Invalid API token" });
    await expect(getIdentity()).rejects.toThrow("403: Invalid API token");
    expect(store.has("sos_token")).toBe(false);
    expect(events).toEqual([SIGNED_OUT_EVENT]);
  });

  it("stays signed in for other refusals and errors", async () => {
    for (const [status, error] of [
      [403, "Cross-site request refused"],
      [401, "Authentication required"],
      [500, "boom"],
    ] as const) {
      answer(status, { error });
      await expect(getIdentity()).rejects.toThrow(String(status));
    }
    expect(store.get("sos_token")).toBe("t");
    expect(events).toEqual([]);
  });

  it("checks a token before it's stored", async () => {
    answer(200, { jobOwner: "owner" });
    expect(await checkToken("good")).toBeNull();
    answer(403, { error: "Invalid API token" });
    expect(await checkToken("bad")).toMatch(/didn't accept/);
    answer(502, {});
    expect(await checkToken("any")).toMatch(/502/);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("offline")));
    expect(await checkToken("any")).toMatch(/Couldn't reach/);
  });
});
