#!/usr/bin/env node
// Fails when Biome reports more warnings than the budget in .biome-warning-budget,
// so the count can only go down. Lower the budget when you fix warnings.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const budget = Number.parseInt(readFileSync(".biome-warning-budget", "utf-8"), 10);
const run = spawnSync("npx", ["biome", "check", "."], { encoding: "utf-8" });
const output = `${run.stdout}${run.stderr}`;
const found = Number.parseInt(output.match(/Found (\d+) warnings?\./)?.[1] ?? "0", 10);

if (run.status !== 0) {
  process.stdout.write(output);
  process.exit(run.status ?? 1);
}
if (found > budget) {
  process.stderr.write(`Biome found ${found} warnings; the budget is ${budget}. Fix the new ones.\n`);
  process.exit(1);
}
const note = found < budget ? ` Lower .biome-warning-budget to ${found}.` : "";
process.stdout.write(`Biome warnings: ${found} (budget ${budget}).${note}\n`);
