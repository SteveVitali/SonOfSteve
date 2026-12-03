import { useCallback, useEffect, useState } from "react";
import { getRoutingConfig, type ResearchStrategy, saveRoutingConfig } from "../../api.js";
import { css } from "../../styles/theme.js";
import { ResearchHistory } from "../kb/ResearchHistory.js";
import { ResearchPlayground } from "../kb/ResearchPlayground.js";
import { StrategyComparison } from "../kb/StrategyComparison.js";
import { CapabilityNotice } from "../shared/CapabilityNotice.js";
import { PageHeader } from "../shared/PageHeader.js";

const STRATEGY_OPTIONS: Array<{ value: ResearchStrategy | ""; label: string; desc: string }> = [
  {
    value: "",
    label: "Off (basic vector search)",
    desc: "Use basic vector search for KB context in chat/Slack",
  },
  { value: "simple", label: "Simple", desc: "Fast — HyDE + reranking (~2-4s, ~3 LLM calls)" },
  {
    value: "deep",
    label: "Deep",
    desc: "Thorough — decomposition + follow-up retrieval + CRAG-style grading (~5-15s, ~5-10 LLM calls)",
  },
  {
    value: "agent",
    label: "Agent",
    desc: "Full agent — ReAct tool-use loop (~10-30s, ~8-20 LLM calls)",
  },
];

// The server's budget when kb_context_max_tokens is unset (DEFAULT_KB_MAX_TOKENS in
// src/server/slack/messageRouter.ts). Showing anything else would misstate it.
const DEFAULT_MAX_TOKENS = 2000;

export function ResearchPage() {
  // Global config state
  const [configLoading, setConfigLoading] = useState(true);
  const [configSaving, setConfigSaving] = useState(false);
  const [configError, setConfigError] = useState("");
  const [configSuccess, setConfigSuccess] = useState("");

  // biome-ignore lint/suspicious/noExplicitAny: dynamic routing config
  const [routingConfig, setRoutingConfig] = useState<any>(null);

  // Editable fields
  const [chatStrategy, setChatStrategy] = useState<ResearchStrategy | "">("");
  const [maxTokens, setMaxTokens] = useState<number>(DEFAULT_MAX_TOKENS);
  const [dirty, setDirty] = useState(false);

  const loadConfig = useCallback(async () => {
    setConfigLoading(true);
    setConfigError("");
    try {
      const { config } = await getRoutingConfig();
      setRoutingConfig(config);
      setChatStrategy(config.kb_research_strategy || "");
      setMaxTokens(config.kb_context_max_tokens || DEFAULT_MAX_TOKENS);
    } catch (err: unknown) {
      setConfigError((err as Error).message);
    } finally {
      setConfigLoading(false);
    }
  }, []);

  useEffect(() => {
    loadConfig();
  }, [loadConfig]);

  // Clear success message after 3s
  useEffect(() => {
    if (!configSuccess) return;
    const t = setTimeout(() => setConfigSuccess(""), 3000);
    return () => clearTimeout(t);
  }, [configSuccess]);

  const handleSaveConfig = async () => {
    if (!routingConfig) return;
    setConfigSaving(true);
    setConfigError("");
    setConfigSuccess("");
    try {
      const updated = { ...routingConfig };
      if (chatStrategy) {
        updated.kb_research_strategy = chatStrategy;
      } else {
        delete updated.kb_research_strategy;
      }
      updated.kb_context_max_tokens = maxTokens;
      await saveRoutingConfig(updated);
      setRoutingConfig(updated);
      setDirty(false);
      setConfigSuccess("Saved");
    } catch (err: unknown) {
      setConfigError((err as Error).message);
    } finally {
      setConfigSaving(false);
    }
  };

  return (
    <div>
      <CapabilityNotice name="research" />
      <PageHeader title="Research" />

      {/* Global Config Controls */}
      <div style={{ ...css.card, marginBottom: 20 }}>
        <h3 style={{ fontSize: 15, fontWeight: 600, margin: "0 0 4px" }}>Global Research Config</h3>
        {/* Only the legacy {KB_CONTEXT} path in messageRouter.ts reads these keys, and the
            shipped prompt uses {CONTEXT}: say so rather than imply they always apply. */}
        <p style={{ fontSize: 12, color: "var(--fg2)", margin: "0 0 16px" }}>
          Applies only when the system prompt uses the older{" "}
          <code style={{ fontSize: 11 }}>{"{KB_CONTEXT}"}</code> placeholder instead of{" "}
          <code style={{ fontSize: 11 }}>{"{CONTEXT}"}</code>. The default prompt uses{" "}
          <code style={{ fontSize: 11 }}>{"{CONTEXT}"}</code>, which unified context assembly fills
          (its budget is <code style={{ fontSize: 11 }}>SOS_CONTEXT_MAX_TOKENS</code>), so these
          settings have no effect with it. Saved in{" "}
          <code style={{ fontSize: 11 }}>routing-config.yaml</code>.
        </p>

        {configLoading ? (
          <div style={{ fontSize: 13, color: "var(--fg2)" }}>Loading config...</div>
        ) : (
          <>
            {configError && <div style={{ ...css.error, marginBottom: 12 }}>{configError}</div>}

            <div style={{ display: "flex", gap: 24, flexWrap: "wrap", marginBottom: 16 }}>
              {/* Chat/Slack research strategy */}
              <div style={{ flex: "1 1 280px", minWidth: 220 }}>
                <label style={{ ...css.label, marginBottom: 6 }}>Chat / Slack KB Strategy</label>
                <select
                  value={chatStrategy}
                  onChange={(e) => {
                    setChatStrategy(e.target.value as ResearchStrategy | "");
                    setDirty(true);
                  }}
                  style={{ ...css.input, width: "100%", cursor: "pointer" }}
                >
                  {STRATEGY_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
                <div style={{ fontSize: 11, color: "var(--fg2)", marginTop: 4 }}>
                  {STRATEGY_OPTIONS.find((o) => o.value === chatStrategy)?.desc}
                </div>
              </div>

              {/* Max context tokens */}
              <div style={{ flex: "0 1 180px", minWidth: 140 }}>
                <label style={{ ...css.label, marginBottom: 6 }}>Max Context Tokens</label>
                <input
                  type="number"
                  style={{ ...css.input, width: "100%" }}
                  value={maxTokens}
                  min={500}
                  max={32000}
                  step={500}
                  onChange={(e) => {
                    setMaxTokens(Number(e.target.value));
                    setDirty(true);
                  }}
                />
                <div style={{ fontSize: 11, color: "var(--fg2)", marginTop: 4 }}>
                  Token budget for {"{KB_CONTEXT}"} (default {DEFAULT_MAX_TOKENS.toLocaleString()})
                </div>
              </div>
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
              <button
                type="button"
                style={css.btnPrimary}
                disabled={!dirty || configSaving}
                onClick={handleSaveConfig}
              >
                {configSaving ? "Saving..." : "Save Config"}
              </button>
              {dirty && <span style={{ fontSize: 12, color: "var(--fg2)" }}>Unsaved changes</span>}
              {configSuccess && (
                <span style={{ fontSize: 12, color: "#22c55e", fontWeight: 600 }}>
                  {configSuccess}
                </span>
              )}
            </div>
          </>
        )}
      </div>

      {/* Research Playground */}
      <ResearchPlayground />

      {/* Strategy Comparison */}
      <StrategyComparison />

      {/* Research History */}
      <ResearchHistory />
    </div>
  );
}
