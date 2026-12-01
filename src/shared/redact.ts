/**
 * Secret redaction for text that leaves the machine: GitHub PR bodies, review
 * comments and replies, and chat summaries. Agent output can quote anything
 * the agent read (a `.env`, a test log, `env`), so it's filtered at every
 * boundary where it's posted.
 */

/** Well-known credential formats. Shared with the logger. */
export const SECRET_PATTERNS: readonly RegExp[] = [
  /xox[abprse]-[A-Za-z0-9-]{8,}/g, // Slack bot/app/user tokens
  /xapp-[A-Za-z0-9-]{8,}/g,
  /gh[pousr]_[A-Za-z0-9]{30,}/g, // GitHub classic tokens
  /github_pat_[A-Za-z0-9_]{30,}/g, // GitHub fine-grained tokens
  /sk-ant-[A-Za-z0-9_-]{20,}/g, // Anthropic
  /sk-(?:proj-)?[A-Za-z0-9_-]{20,}/g, // OpenAI-style
  /AKIA[0-9A-Z]{16}/g, // AWS access key ID
  /Bearer\s+[A-Za-z0-9._~+/-]{20,}=*/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

/** Credentials embedded in connection strings: scheme://user:pass@host. */
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s:/@]+:[^\s@/]+@/gi;

/** Env var names whose values are treated as secrets. */
const SECRET_NAME =
  /TOKEN|SECRET|PASSWORD|PASSWD|PASS\b|_PASS|API_?KEY|PRIVATE|CREDENTIAL|AUTH(?!OR)|COOKIE|_KEY$|^MONGO_URI$|DATABASE_URL/i;

/** Names that match SECRET_NAME but hold paths or identities, not secrets. */
const NOT_SECRET_NAME = /(_DIR|_PATH|_FILE|_HOME|_NAME|_EMAIL)$/i;

/** Values shorter than this are too likely to collide with ordinary text. */
const MIN_SECRET_LENGTH = 8;

export const REDACTED = "[REDACTED]";

/** Replace well-known credential formats. Cheap; safe for every log line. */
export function redactPatterns(text: string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, REDACTED);
  return out.replace(URL_CREDENTIALS, `$1${REDACTED}@`);
}

/** Values of env vars whose names look secret, longest first. */
export function secretEnvValues(env: NodeJS.ProcessEnv = process.env): string[] {
  const values = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (!value || value.length < MIN_SECRET_LENGTH) continue;
    if (SECRET_NAME.test(name) && !NOT_SECRET_NAME.test(name)) values.add(value);
  }
  return [...values].sort((a, b) => b.length - a.length);
}

/**
 * Redact known credential formats and the literal values of secret-looking
 * env vars. Use before posting any agent- or tool-produced text externally.
 */
export function redactSecrets(text: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!text) return text;
  let out = text;
  for (const value of secretEnvValues(env)) out = out.split(value).join(REDACTED);
  return redactPatterns(out);
}
