import { type FormEvent, useState } from "react";
import { checkToken } from "../api.js";
import { css } from "../styles/theme.js";

interface TokenSetupProps {
  onSet: () => void;
  /** The stored token stopped working. */
  rejected?: boolean;
}

export function TokenSetup({ onSet, rejected }: TokenSetupProps) {
  const [token, setToken] = useState("");
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState(
    rejected ? "The server no longer accepts your token. Enter it again." : "",
  );

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const value = token.trim();
    if (!value || checking) return;
    setChecking(true);
    const problem = await checkToken(value);
    setChecking(false);
    if (problem) {
      setError(problem);
      return;
    }
    localStorage.setItem("sos_token", value);
    onSet();
  };

  return (
    <form style={css.tokenSetup} onSubmit={submit}>
      <h2 style={{ marginBottom: 16 }}>Son of Steve</h2>
      <p style={{ color: "var(--fg2)", marginBottom: 16, fontSize: 14 }}>
        Enter your web token (SOS_WEB_TOKEN, or SOS_INTERNAL_API_TOKEN if that isn't set) to access
        the dashboard.
      </p>
      <div style={css.field}>
        <input
          style={css.input}
          type="password"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          placeholder="API token"
          aria-label="API token"
        />
      </div>
      {error && (
        <div role="alert" style={css.error}>
          {error}
        </div>
      )}
      <button type="submit" style={css.btnPrimary} disabled={checking}>
        {checking ? "Checking…" : "Connect"}
      </button>
    </form>
  );
}
