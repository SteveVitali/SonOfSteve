import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createHealthHandler, pingMongo } from "./health.js";

function app(ping: () => Promise<void>) {
  const a = express();
  a.get("/api/health", createHealthHandler(ping));
  return a;
}

describe("GET /api/health", () => {
  it("returns 200 when MongoDB answers the ping", async () => {
    const res = await request(app(async () => {})).get("/api/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok", mongo: "ok" });
  });

  it("returns 503 without error details when the ping fails", async () => {
    const res = await request(
      app(async () => {
        throw new Error("connect ECONNREFUSED 10.0.0.5:27017 (secret detail)");
      }),
    ).get("/api/health");
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: "error", mongo: "unreachable" });
    expect(JSON.stringify(res.body)).not.toContain("ECONNREFUSED");
  });

  it("pingMongo rejects when MongoDB is not connected", async () => {
    await expect(pingMongo(50)).rejects.toThrow();
  });
});
