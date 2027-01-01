import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { Job } from "../../api.js";
import { PerformanceCard } from "./PerformanceCard.js";

it("includes cached tokens in session and total input while keeping older sessions readable", () => {
  const job: Job = {
    task_id: "demo",
    task_text: "Check greetings",
    source: { type: "web" },
    requested_by: "owner",
    status: "DONE",
    created_at: "",
    updated_at: "",
    metrics: {
      claude: {
        sessions: [
          {
            phase: "code",
            input_tokens: 7,
            cache_read_input_tokens: 9000,
            cache_creation_input_tokens: 500,
          },
          { phase: "review", input_tokens: 2000 },
        ],
        total_input_tokens: 2007,
        total_cache_read_input_tokens: 9000,
        total_cache_creation_input_tokens: 500,
      },
    },
  };
  const html = renderToStaticMarkup(createElement(PerformanceCard, { job }));
  expect(html).toContain(">9.5K<");
  expect(html).toContain(">2.0K<");
  expect(html).toContain(">11.5K<");
});
