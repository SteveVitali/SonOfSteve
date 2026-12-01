/**
 * Lightweight template engine for routing config reply templates.
 *
 * Supports:
 * - {{var}}           — interpolate variable
 * - {{var:start:end}} — interpolate with slice (e.g. {{task_id:0:8}})
 * - {{var | default:"x"}} — interpolate, falling back to "x" when empty
 * - {{?var}}...{{/var}} — conditional block (render only if var is truthy)
 * - {{args.field}}    — nested access (args.task_id, ctx.github_username)
 *
 * Rendering is single-pass: interpolated values are never scanned for
 * `{{…}}` again, so text from users or the LLM can't smuggle in a template
 * (for example `{{env.SLACK_BOT_TOKEN}}`) that would be expanded later.
 */

export interface TemplateContext {
  [key: string]: unknown;
  args?: Record<string, unknown>;
  ctx?: Record<string, unknown>;
  /**
   * Server env vars, present only when an execution explicitly allowlists
   * them (webhook `env:`). Never part of the default context.
   */
  env?: Record<string, string>;
}

export interface RenderOptions {
  /**
   * Transform each interpolated value before insertion (e.g. URL-encode).
   * Receives the variable path so trusted values can be treated differently.
   */
  escape?: (value: string, path: string) => string;
}

function resolve(ctx: TemplateContext, path: string): unknown {
  const parts = path.split(".");
  let current: unknown = ctx;
  for (const part of parts) {
    if (current == null || typeof current !== "object") return undefined;
    if (!Object.hasOwn(current as object, part)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function stringify(value: unknown): string {
  if (value == null) return "";
  if (Array.isArray(value)) return value.join(", ");
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

const DEFAULT_RE = /^(.+?)\s*\|\s*default:\s*"([^"]*)"$/;
const SLICE_RE = /^([^:]+):(\d+):(\d+)$/;

/** Evaluate one `{{…}}` expression (without the braces). */
function evaluate(expr: string, ctx: TemplateContext, opts: RenderOptions): string {
  const esc = (value: string, path: string) => (opts.escape ? opts.escape(value, path) : value);

  const def = expr.match(DEFAULT_RE);
  if (def) {
    const path = def[1].trim();
    const val = stringify(resolve(ctx, path));
    return val ? esc(val, path) : def[2];
  }

  const slice = expr.match(SLICE_RE);
  if (slice) {
    const path = slice[1].trim();
    const val = stringify(resolve(ctx, path));
    return esc(val.slice(parseInt(slice[2], 10), parseInt(slice[3], 10)), path);
  }

  const path = expr.trim();
  return esc(stringify(resolve(ctx, path)), path);
}

/**
 * Render a template string with the given context.
 */
export function renderTemplate(
  template: string,
  ctx: TemplateContext,
  opts: RenderOptions = {},
): string {
  if (!template) return "";

  // 1. Conditional blocks: {{?var}}...{{/var}}. Operates on template text only.
  const withBlocks = template.replace(
    /\{\{\?([^}]+)\}\}([\s\S]*?)\{\{\/\1\}\}/g,
    (_match, varName, body) => {
      const val = resolve(ctx, varName.trim());
      if (!val || (Array.isArray(val) && val.length === 0)) return "";
      return body;
    },
  );

  // 2. Interpolation in one pass: replacement output is never re-scanned.
  return withBlocks.replace(/\{\{([^{}]+)\}\}/g, (_match, expr: string) =>
    evaluate(expr, ctx, opts),
  );
}

/** Names referenced as `{{env.NAME…}}` anywhere in `text`. */
export function referencedEnvNames(text: string): string[] {
  const names = new Set<string>();
  for (const m of text.matchAll(/\{\{\??\s*env\.([A-Za-z_][A-Za-z0-9_]*)/g)) names.add(m[1]);
  return [...names];
}
