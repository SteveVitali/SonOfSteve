import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_MONGO_URI, resolveMongoUri } from "./config.js";

describe("resolveMongoUri", () => {
  afterEach(() => vi.restoreAllMocks());

  it("defaults to the local Docker Compose MongoDB", () => {
    expect(resolveMongoUri({})).toBe(DEFAULT_MONGO_URI);
    expect(DEFAULT_MONGO_URI).toBe("mongodb://localhost:27017");
  });

  it("prefers MONGO_URI over everything else", () => {
    expect(
      resolveMongoUri({
        MONGO_URI: "mongodb://db:27017",
        MONGO_HOST: "cluster.example.net",
        MONGO_USERNAME: "u",
        MONGO_PASSWORD: "p",
      }),
    ).toBe("mongodb://db:27017");
  });

  it("builds an Atlas SRV URI from MONGO_HOST and URL-encodes credentials", () => {
    expect(
      resolveMongoUri({
        MONGO_HOST: "cluster.example.net",
        MONGO_USERNAME: "me@x",
        MONGO_PASSWORD: "p:ss/word",
      }),
    ).toBe("mongodb+srv://me%40x:p%3Ass%2Fword@cluster.example.net");
  });

  it("exits when MONGO_HOST is set without credentials", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("exit");
    }) as never);
    expect(() => resolveMongoUri({ MONGO_HOST: "cluster.example.net" })).toThrow("exit");
    expect(exit).toHaveBeenCalledWith(1);
  });
});
