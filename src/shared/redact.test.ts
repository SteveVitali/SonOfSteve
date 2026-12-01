import { describe, expect, it } from "vitest";
import { REDACTED, redactPatterns, redactSecrets, secretEnvValues } from "./redact.js";

describe("redactPatterns", () => {
  it.each([
    ["slack bot", "token xoxb-1234567890-abcdefgh here"],
    ["slack app", "xapp-1-A0000000-abcdef123456"],
    ["github classic", `ghp_${"a".repeat(36)}`],
    ["github fine-grained", `github_pat_${"A1_".repeat(15)}`],
    ["anthropic", `sk-ant-api03-${"x".repeat(30)}`],
    ["openai", `sk-proj-${"y".repeat(30)}`],
    ["aws key id", "AKIAABCDEFGHIJKLMNOP"],
    ["bearer", `Authorization: Bearer ${"z".repeat(30)}`],
    ["private key", "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----"],
  ])("redacts %s", (_name, text) => {
    expect(redactPatterns(text)).toContain(REDACTED);
  });

  it("redacts credentials in connection strings but keeps the host", () => {
    expect(redactPatterns("mongodb+srv://user:hunter22@cluster.example.net/db")).toBe(
      `mongodb+srv://${REDACTED}@cluster.example.net/db`,
    );
  });

  it("leaves ordinary text alone", () => {
    const text = "Fixed the bug in src/app.ts; see https://github.com/o/r/pull/1 (sha abc1234).";
    expect(redactPatterns(text)).toBe(text);
  });
});

describe("redactSecrets", () => {
  const env = {
    MY_SERVICE_TOKEN: "s3cr3t-value-123",
    DB_PASSWORD: "correct horse battery",
    SHORT_TOKEN: "abc",
    GIT_AUTHOR_NAME: "Ada Lovelace",
    PASSWORD_STORE_DIR: "/home/ada/.password-store",
    HOME: "/home/ada",
  };

  it("redacts literal values of secret-looking env vars", () => {
    const out = redactSecrets(
      "env: MY_SERVICE_TOKEN=s3cr3t-value-123 and pw correct horse battery",
      env,
    );
    expect(out).not.toContain("s3cr3t-value-123");
    expect(out).not.toContain("correct horse battery");
  });

  it("ignores short values, identities and paths", () => {
    expect(secretEnvValues(env)).toEqual(["correct horse battery", "s3cr3t-value-123"]);
    expect(redactSecrets("by Ada Lovelace in /home/ada; abc", env)).toBe(
      "by Ada Lovelace in /home/ada; abc",
    );
  });
});
