import { useEffect, useState } from "react";
import { type CapabilityName, getCapabilities } from "../../api.js";

/** Explains why an optional module is off. Renders nothing when it's on. */
export function CapabilityNotice({ name }: { name: CapabilityName }) {
  const [reason, setReason] = useState<string | undefined>();

  useEffect(() => {
    let active = true;
    getCapabilities()
      .then(({ capabilities }) => {
        const c = capabilities[name];
        if (active) setReason(c.enabled ? undefined : c.reason);
      })
      .catch(() => {
        /* the page's own requests report connection problems */
      });
    return () => {
      active = false;
    };
  }, [name]);

  if (!reason) return null;
  return (
    <div
      role="status"
      style={{
        padding: "10px 14px",
        marginBottom: 16,
        border: "1px solid var(--border)",
        borderRadius: 6,
        fontSize: 13,
        color: "var(--fg2)",
      }}
    >
      <strong>Experimental module, off.</strong> {reason} Then restart the server.
    </div>
  );
}
