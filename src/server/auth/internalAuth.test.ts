import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import {
  assertBasicAuthConfig,
  basicAuth,
  buildWebAuth,
  internalAuth,
  safeEqual,
} from "./internalAuth.js";

const TOKEN = "secret-token-123";

function app(...mw: express.RequestHandler[]) {
  const a = express();
  a.use(express.json());
  a.all("/{*rest}", ...mw, (_req, res) => {
    res.json({ ok: true });
  });
  return a;
}

const basic = (u: string, p: string) => `Basic ${Buffer.from(`${u}:${p}`).toString("base64")}`;

describe("safeEqual", () => {
  it("compares strings of any length in constant time", () => {
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abd")).toBe(false);
    expect(safeEqual("abc", "abcd")).toBe(false);
    expect(safeEqual("", "")).toBe(true);
  });
});

describe("internalAuth", () => {
  const a = app(internalAuth(TOKEN));

  it("accepts Bearer and X-SOS-Token", async () => {
    await request(a).get("/x").set("Authorization", `Bearer ${TOKEN}`).expect(200);
    await request(a).get("/x").set("X-SOS-Token", TOKEN).expect(200);
  });

  it("401 without a token, 403 with a wrong one", async () => {
    await request(a).get("/x").expect(401);
    await request(a).get("/x").set("Authorization", "Bearer nope").expect(403);
    await request(a).get("/x").set("Authorization", "Basic abc").expect(401);
  });

  it("accepts ?token= only on EventSource requests", async () => {
    await request(a).get(`/x?token=${TOKEN}`).expect(401);
    await request(a).post(`/x?token=${TOKEN}`).set("Accept", "text/event-stream").expect(401);
    await request(a).get(`/x?token=${TOKEN}`).set("Accept", "text/event-stream").expect(200);
  });

  it("refuses to build with an empty token", () => {
    expect(() => internalAuth("")).toThrow();
  });
});

describe("basicAuth", () => {
  const a = app(basicAuth("admin", "pa:ss:word"));

  it("accepts valid credentials, including a password with colons", async () => {
    await request(a).get("/x").set("Authorization", basic("admin", "pa:ss:word")).expect(200);
  });

  it("challenges missing or wrong credentials", async () => {
    const r = await request(a).get("/x").expect(401);
    expect(r.headers["www-authenticate"]).toContain("Basic");
    await request(a).get("/x").set("Authorization", basic("admin", "pa")).expect(401);
    await request(a).get("/x").set("Authorization", basic("root", "pa:ss:word")).expect(401);
  });
});

describe("buildWebAuth", () => {
  it("fails closed: a half-set Basic pair is a configuration error", () => {
    expect(() => assertBasicAuthConfig("admin", undefined)).toThrow(/set together/);
    expect(() => assertBasicAuthConfig(undefined, "pw")).toThrow(/set together/);
    expect(() => buildWebAuth({ token: TOKEN, basicUser: "admin" })).toThrow(/set together/);
    expect(() => assertBasicAuthConfig(undefined, undefined)).not.toThrow();
  });

  it("token only: requires the token", async () => {
    const a = app(...buildWebAuth({ token: TOKEN }));
    await request(a).get("/x").expect(401);
    await request(a).get("/x").set("X-SOS-Token", TOKEN).expect(200);
  });

  it("Basic is layered in front of the token, never instead of it", async () => {
    const a = app(...buildWebAuth({ token: TOKEN, basicUser: "admin", basicPass: "pw" }));
    // Basic alone is not enough.
    await request(a).get("/x").set("Authorization", basic("admin", "pw")).expect(401);
    // Token alone is not enough.
    await request(a).get("/x").set("X-SOS-Token", TOKEN).expect(401);
    // Both pass.
    await request(a)
      .get("/x")
      .set("Authorization", basic("admin", "pw"))
      .set("X-SOS-Token", TOKEN)
      .expect(200);
  });

  it("refuses cross-site state changes", async () => {
    const a = app(...buildWebAuth({ token: TOKEN }));
    await request(a)
      .post("/x")
      .set("X-SOS-Token", TOKEN)
      .set("Sec-Fetch-Site", "cross-site")
      .expect(403);
    await request(a)
      .post("/x")
      .set("X-SOS-Token", TOKEN)
      .set("Sec-Fetch-Site", "same-origin")
      .expect(200);
    await request(a)
      .get("/x")
      .set("X-SOS-Token", TOKEN)
      .set("Sec-Fetch-Site", "cross-site")
      .expect(200);
  });
});
