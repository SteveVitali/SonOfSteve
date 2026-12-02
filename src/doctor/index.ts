import "dotenv/config";
import { resolveLlmProvider, resolveMongoUri } from "../server/config.js";
import { getModelRegistry } from "../shared/modelConfig.js";
import {
  type CheckResult,
  checkAnthropic,
  checkGateway,
  checkMongo,
  checkOptional,
  checkRequiredEnv,
  localWorkerChecks,
} from "./checks.js";

const MARK = { ok: "✓", warn: "!", fail: "✗" } as const;

function print(title: string, results: CheckResult[]): void {
  process.stdout.write(`\n${title}\n`);
  for (const r of results) process.stdout.write(`  ${MARK[r.status]} ${r.name}: ${r.detail}\n`);
}

async function main(): Promise<number> {
  const env = checkRequiredEnv();
  // An unset path already has its own line; don't report it twice.
  const unset = new Set(env.filter((r) => r.status === "fail").map((r) => r.name));
  const local = localWorkerChecks().filter(
    (r) =>
      !(r.name === "Workspace" && unset.has("SOS_WORKSPACE_ROOT")) &&
      !(r.name === "Repo registry" && unset.has("SOS_REPO_REGISTRY")),
  );
  const required = [...env, ...local];
  const services = await Promise.all([
    checkMongo(resolveMongoUri()),
    resolveLlmProvider() === "anthropic"
      ? checkAnthropic(getModelRegistry().routing.model)
      : checkGateway(),
  ]);
  print("Setup", required);
  print("Services", services);
  print("Optional", checkOptional());

  const failed = [...required, ...services].filter((r) => r.status === "fail").length;
  process.stdout.write(failed ? `\n${failed} problem(s) to fix.\n` : "\nReady. Run: npm start\n");
  return failed ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    process.stderr.write(`doctor failed: ${(err as Error).message}\n`);
    process.exit(1);
  },
);
