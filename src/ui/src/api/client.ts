/** HTTP helpers and the web token. */
export const BASE = "/api/web";

export function getHeaders(): HeadersInit {
  const token = localStorage.getItem("sos_token") || "";
  return {
    "Content-Type": "application/json",
    ...(token ? { "X-SOS-Token": token } : {}),
  };
}

export async function readNDJSONStream<T>(
  res: Response,
  onEvent?: (event: T) => void,
): Promise<T[]> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const events: T[] = [];

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    for (;;) {
      const newlineIdx = buffer.indexOf("\n");
      if (newlineIdx === -1) break;
      const line = buffer.slice(0, newlineIdx).trim();
      buffer = buffer.slice(newlineIdx + 1);
      if (!line) continue;
      try {
        const event: T = JSON.parse(line);
        events.push(event);
        onEvent?.(event);
      } catch {
        // skip malformed lines
      }
    }
  }

  return events;
}

// biome-ignore lint/suspicious/noExplicitAny: dynamic API type
export async function request<T>(method: string, path: string, body?: any): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: getHeaders(),
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    if (isTokenRejection(res.status, text)) signOut();
    throw new Error(`${res.status}: ${errorText(text)}`);
  }
  return res.json();
}

/** The server's `{ error }` message, or the body as it is. */
function errorText(body: string): string {
  try {
    const { error } = JSON.parse(body);
    return typeof error === "string" ? error : body;
  } catch {
    return body;
  }
}

/** Fired when the server rejects the stored token, so the app can ask again. */
export const SIGNED_OUT_EVENT = "sos:signed-out";

/** The token was refused, as opposed to basic auth or the cross-site check. */
function isTokenRejection(status: number, body: string): boolean {
  return (status === 401 || status === 403) && /(Missing|Invalid) API token/.test(body);
}

function signOut(): void {
  localStorage.removeItem("sos_token");
  window.dispatchEvent(new Event(SIGNED_OUT_EVENT));
}

/** Try a token. Returns why it doesn't work, or null if it does. */
export async function checkToken(token: string): Promise<string | null> {
  try {
    const res = await fetch(`${BASE}/identity`, { headers: { "X-SOS-Token": token } });
    if (res.ok) return null;
    const text = await res.text().catch(() => "");
    return isTokenRejection(res.status, text)
      ? "The server didn't accept that token."
      : `The server answered with an error (${res.status}).`;
  } catch {
    return "Couldn't reach the server.";
  }
}
