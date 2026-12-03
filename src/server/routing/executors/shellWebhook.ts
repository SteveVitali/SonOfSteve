/** The shell and webhook executors, which run configured commands and calls. */
import { execFile } from "node:child_process";
import { createLogger } from "../../../shared/logger.js";
import type { CommandContext, CommandResult } from "../../slack/commandExecutor.js";
import type { RoutedAction } from "../../slack/messageRouter.js";
import type { ShellExecution, WebhookExecution } from "../routingTypes.js";
import { referencedEnvNames, renderTemplate, type TemplateContext } from "../template.js";
import { appendReply, pickEnv, tplCtx } from "./context.js";

const log = createLogger("server:routing:executors");

// --- Executor: shell ---

/** Env vars every shell action gets; everything else must be allowlisted via `env:`. */
const SHELL_BASE_ENV = ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR"];

export function shellActionsEnabled(): boolean {
  return process.env.SOS_ENABLE_SHELL_ACTIONS === "true";
}

/** Expose tool arguments to the command as `SOS_ARG_<NAME>` env vars (never interpolated). */
function shellArgEnv(action: RoutedAction, ctx: CommandContext): Record<string, string> {
  const env: Record<string, string> = {
    SOS_USER_ID: ctx.userId ?? "",
    SOS_OWNER_ID: ctx.ownerId ?? "",
  };
  for (const [key, value] of Object.entries(action.args ?? {})) {
    const name = `SOS_ARG_${key.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
    env[name] =
      value == null
        ? ""
        : Array.isArray(value)
          ? value.join(", ")
          : typeof value === "object"
            ? JSON.stringify(value)
            : String(value);
  }
  return env;
}

/**
 * Run a command configured in the routing YAML. Off unless
 * SOS_ENABLE_SHELL_ACTIONS=true, and owner-only (see OWNER_ONLY_EXEC_TYPES).
 *
 * - `argv`: program + arguments run without a shell. `argv[0]` must be a
 *   literal; later elements may use templates, each rendered into exactly one
 *   argument.
 * - `command`: run with `sh -c`, but templates are rejected; read arguments
 *   from `$SOS_ARG_<NAME>` env vars instead.
 * The child gets PATH/HOME/LANG/LC_ALL/TMPDIR, the `SOS_ARG_*` vars, and only
 * the server env vars named in `env:`.
 */
export async function executeShell(
  action: RoutedAction,
  ctx: CommandContext,
  execDef: ShellExecution,
): Promise<CommandResult> {
  const fail = (message: string, actionTaken: string): CommandResult => ({
    reply: appendReply(
      action.reply,
      renderTemplate(
        execDef.reply_error || "⚠️ Command failed: {{error}}",
        tplCtx(action, ctx, { error: message }),
      ),
    ),
    actionTaken,
  });

  if (!shellActionsEnabled()) {
    log.warn("Shell action requested but SOS_ENABLE_SHELL_ACTIONS is not true");
    return {
      reply: appendReply(
        action.reply,
        "⚠️ Shell actions are disabled on this server (set SOS_ENABLE_SHELL_ACTIONS=true to allow them).",
      ),
      actionTaken: "shell: disabled",
    };
  }

  let file: string;
  let args: string[];
  if (execDef.argv && execDef.argv.length > 0) {
    if (execDef.argv[0].includes("{{")) {
      return fail(
        "argv[0] must be a literal program path, not a template",
        "shell: invalid config",
      );
    }
    const tc = tplCtx(action, ctx);
    [file, ...args] = [execDef.argv[0], ...execDef.argv.slice(1).map((a) => renderTemplate(a, tc))];
  } else if (execDef.command) {
    if (execDef.command.includes("{{")) {
      return fail(
        "`command` must not contain {{…}} templates; use `argv`, or read $SOS_ARG_<NAME> env vars",
        "shell: invalid config",
      );
    }
    file = "sh";
    args = ["-c", execDef.command];
  } else {
    return fail("shell action has neither `argv` nor `command`", "shell: invalid config");
  }

  const env = { ...pickEnv(SHELL_BASE_ENV), ...pickEnv(execDef.env), ...shellArgEnv(action, ctx) };
  const timeout = (execDef.timeout_seconds || 30) * 1000;

  return new Promise((resolve) => {
    execFile(file, args, { timeout, env }, (err, stdout, stderr) => {
      if (err) {
        log.error("Shell execution failed", { file, error: (err as Error).message });
        const reply = renderTemplate(
          execDef.reply_error || "⚠️ Command failed: {{error}}",
          tplCtx(action, ctx, { error: (err as Error).message, stderr }),
        );
        resolve({
          reply: appendReply(action.reply, reply),
          actionTaken: "shell: failed",
        });
        return;
      }

      const trimmed = stdout.trim();
      if (!trimmed && execDef.reply_empty) {
        resolve({
          reply: appendReply(action.reply, execDef.reply_empty),
          actionTaken: "shell: empty",
        });
        return;
      }

      const reply = renderTemplate(
        execDef.reply_template || "{{stdout}}",
        tplCtx(action, ctx, { stdout: trimmed, stderr: stderr.trim() }),
      );
      resolve({
        reply: appendReply(action.reply, reply),
        actionTaken: "shell: ok",
      });
    });
  });
}

// --- Executor: webhook ---

/** Render every string leaf of a JSON body; values are never spliced into JSON text. */
function renderJsonBody(value: unknown, tc: TemplateContext): unknown {
  if (typeof value === "string") return renderTemplate(value, tc);
  if (Array.isArray(value)) return value.map((v) => renderJsonBody(v, tc));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, renderJsonBody(v, tc)]),
    );
  }
  return value;
}

/**
 * Call an HTTP endpoint configured in the routing YAML (owner-only).
 * `{{env.NAME}}` works in url/headers/body only for names listed in `env:`.
 * Interpolated values are URL-encoded in the URL (except allowlisted env
 * values, which are trusted config) and stripped of CR/LF in headers.
 */
export async function executeWebhook(
  action: RoutedAction,
  ctx: CommandContext,
  execDef: WebhookExecution,
): Promise<CommandResult> {
  try {
    const allowed = new Set(execDef.env ?? []);
    const referenced = referencedEnvNames(
      JSON.stringify([execDef.url, execDef.headers ?? {}, execDef.body ?? null]),
    );
    const missing = referenced.filter((n) => !allowed.has(n));
    if (missing.length > 0) {
      throw new Error(
        `webhook references env.${missing.join(", env.")} but its \`env\` allowlist doesn't include ${missing.length > 1 ? "them" : "it"}`,
      );
    }

    const tc: TemplateContext = { ...tplCtx(action, ctx), env: pickEnv(execDef.env) };
    const url = renderTemplate(execDef.url, tc, {
      escape: (v, path) => (path.startsWith("env.") ? v : encodeURIComponent(v)),
    });
    const method = execDef.method || "POST";

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (execDef.headers) {
      for (const [k, v] of Object.entries(execDef.headers)) {
        headers[k] = renderTemplate(v, tc, { escape: (val) => val.replace(/[\r\n]/g, "") });
      }
    }

    const body = execDef.body !== undefined ? renderJsonBody(execDef.body, tc) : undefined;

    const res = await fetch(url, {
      method,
      headers,
      signal: AbortSignal.timeout((execDef.timeout_seconds || 30) * 1000),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`${res.status}: ${text.slice(0, 300)}`);
    }

    const reply = renderTemplate(
      execDef.reply_success || "✅ Done.",
      tplCtx(action, ctx, { response_status: res.status }),
    );
    return { reply: appendReply(action.reply, reply), actionTaken: "webhook: ok" };
  } catch (err: unknown) {
    log.error("Webhook execution failed", { error: (err as Error).message });
    const reply = renderTemplate(
      execDef.reply_error || "⚠️ Webhook failed: {{error}}",
      tplCtx(action, ctx, { error: (err as Error).message }),
    );
    return { reply: appendReply(action.reply, reply), actionTaken: "webhook: failed" };
  }
}
