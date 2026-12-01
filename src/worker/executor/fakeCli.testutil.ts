/**
 * Test helper: put a fake `gh` (or any CLI) first on PATH that records the
 * exact argv and stdin it receives, then prints canned output. Lets tests run
 * real child processes and assert that hostile text arrives as one literal
 * argument instead of being interpreted by a shell.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export interface FakeCall {
  argv: string[];
  stdin: string;
  cwd: string;
  /** Names of the environment variables the process received. */
  envKeys: string[];
}

export interface FakeCli {
  /** Scratch directory; also a convenient cwd for the code under test. */
  dir: string;
  calls(): FakeCall[];
  restore(): void;
}

/**
 * Install fake executables named in `outputs`. Each prints the first entry of
 * its output map whose key is a prefix of the space-joined argv ("" matches all).
 */
export function installFakeCli(outputs: Record<string, Record<string, string>>): FakeCli {
  // realpath: on macOS the temp dir is a symlink into /private.
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "sos-fakecli-")));
  const binDir = path.join(dir, "bin");
  const logFile = path.join(dir, "calls.jsonl");
  mkdirSync(binDir);
  for (const [name, map] of Object.entries(outputs)) {
    const script = `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
let stdin = "";
try { if (!process.stdin.isTTY) stdin = fs.readFileSync(0, "utf8"); } catch {}
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ argv: [${JSON.stringify(name)}, ...argv], stdin, cwd: process.cwd(), envKeys: Object.keys(process.env) }) + "\\n");
const map = ${JSON.stringify(map)};
const joined = argv.join(" ");
const key = Object.keys(map).find((k) => joined.startsWith(k));
if (key !== undefined) process.stdout.write(map[key]);
`;
    const file = path.join(binDir, name);
    writeFileSync(file, script);
    chmodSync(file, 0o755);
  }
  const oldPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${oldPath ?? ""}`;
  return {
    dir,
    calls() {
      if (!existsSync(logFile)) return [];
      return readFileSync(logFile, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as FakeCall);
    },
    restore() {
      process.env.PATH = oldPath;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
