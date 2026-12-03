import { createLogger } from "../../../shared/logger.js";
import { getModelForRole } from "../../../shared/modelConfig.js";
import type { ResearchConfig } from "../../../shared/researchTypes.js";
import { wrapUntrustedContext } from "../../../shared/untrusted.js";
import { storeGeneratedImage } from "../../chat/imageStore.js";
import { searchKnowledgeBases } from "../../kb/kbService.js";
import { StepRecorder } from "../../kb/research/auditLog.js";
import { getResearchLLMClient } from "../../kb/research/llmClient.js";
import { runEvaluator } from "../../kb/research/stages/evaluator.js";
import type { CommandContext, CommandResult } from "../../slack/commandExecutor.js";
import type { RoutedAction } from "../../slack/messageRouter.js";
import type { GenerateImageExecution } from "../routingTypes.js";
import { renderTemplate } from "../template.js";
import { appendReply, getImageGenProvider, tplCtx } from "./context.js";

const log = createLogger("server:routing:executors");

// --- KB-enriched image prompt ---

const DEFAULT_KB_MIN_SCORE = 0.5;

/**
 * Search KBs with the image prompt, filter by score threshold, run the
 * research evaluator to keep only "correct" chunks, then use an LLM call
 * to rewrite the prompt with KB context baked in. Both LLM calls go to the
 * research LLM client: the research model is served there, not by the
 * routing provider.
 *
 * Returns the original prompt unchanged when:
 * - No KB results found
 * - All results below the score threshold
 * - Evaluator finds no "correct" chunks
 * - Any step fails (graceful fallback)
 */
async function enrichImagePromptWithKB(
  prompt: string,
  scopes: string[],
  minScore: number,
): Promise<string> {
  try {
    // 1. Vector search using the image prompt as query
    // biome-ignore lint/suspicious/noExplicitAny: KBScope is a string union
    const results = await searchKnowledgeBases({ query: prompt, scopes: scopes as any[] });
    if (!results.length) {
      log.info("No KB results for image prompt enrichment, using original prompt");
      return prompt;
    }

    // 2. Filter by minimum similarity score
    const aboveThreshold = results.filter((r) => r.score >= minScore);
    if (!aboveThreshold.length) {
      log.info("All KB results below score threshold, skipping enrichment", {
        threshold: minScore,
        top_score: results[0].score,
      });
      return prompt;
    }

    // 3. Run the research evaluator to classify chunks as correct/incorrect/ambiguous.
    // Without a research LLM client there is no rewrite either, so a missing
    // one ends enrichment here (the outer catch keeps the original prompt).
    const researchLLM = getResearchLLMClient();
    let relevantChunks = aboveThreshold;
    try {
      // Create a no-op StepRecorder (throwaway session for audit purposes)
      const noopSession = {
        session_id: "image-enrich",
        original_query: prompt,
        scopes: [],
        config: {} as ResearchConfig,
        steps: [],
        status: "running" as const,
        created_at: new Date(),
      };
      const recorder = new StepRecorder("evaluation", 0, noopSession);
      const evaluation = await runEvaluator(
        prompt,
        aboveThreshold.slice(0, 10),
        { enable_crag: false } as ResearchConfig,
        researchLLM,
        recorder,
      );

      // Keep chunks not classified as "incorrect" (same criteria as research pipeline)
      const relevantEvals = evaluation.evaluations
        .filter((e) => e.relevance !== "incorrect")
        .map((e) => e.chunk);

      if (!relevantEvals.length) {
        log.info("Evaluator found no relevant chunks for image enrichment", {
          total: aboveThreshold.length,
          incorrect: evaluation.incorrect_count,
        });
        return prompt;
      }

      relevantChunks = relevantEvals;
      log.info("Evaluator filtered KB chunks for image enrichment", {
        input: aboveThreshold.length,
        kept: relevantEvals.length,
        incorrect: evaluation.incorrect_count,
      });
    } catch (evalErr: unknown) {
      log.warn("Evaluator failed, using score-filtered chunks for enrichment", {
        error: (evalErr as Error).message,
        chunks: aboveThreshold.length,
      });
      // Fall back to score-filtered chunks without evaluation
      relevantChunks = aboveThreshold.slice(0, 5);
    }

    // 4. Enrichment LLM call — rewrite the prompt with KB context. Chunks are
    // document text, so they are wrapped as data rather than instructions.
    const kbContext = wrapUntrustedContext(
      relevantChunks
        .slice(0, 5)
        .map((r) => r.content)
        .join("\n---\n"),
      "knowledge base documents",
    );

    const response = await researchLLM.chat(
      [
        {
          role: "system",
          content:
            "You are an image prompt writer. You will receive an image generation prompt and relevant context " +
            "from a knowledge base. Rewrite the prompt to incorporate any useful visual details from the context. " +
            "Output ONLY the rewritten prompt — no commentary, no preamble.",
        },
        {
          role: "user",
          content: `Image prompt:\n${prompt}\n\nKnowledge base context:\n${kbContext}`,
        },
      ],
      { max_tokens: 1024 },
    );

    const enriched = response.content.trim();
    if (enriched) {
      log.info("Image prompt enriched with KB context", {
        original_length: prompt.length,
        enriched_length: enriched.length,
        kb_chunks_used: relevantChunks.length,
      });
      return enriched;
    }
    return prompt;
  } catch (err: unknown) {
    log.warn("KB prompt enrichment failed, using original prompt", {
      error: (err as Error).message,
    });
    return prompt;
  }
}

// --- Executor: generate_image ---

export async function executeGenerateImage(
  action: RoutedAction,
  ctx: CommandContext,
  execDef: GenerateImageExecution,
): Promise<CommandResult> {
  const imageGenProvider = getImageGenProvider();
  if (!imageGenProvider?.generateImage) {
    const reply = renderTemplate(
      execDef.reply_unsupported ||
        "⚠️ Image generation isn't available with the current model provider.",
      tplCtx(action, ctx),
    );
    return { reply: appendReply(action.reply, reply), actionTaken: "generate_image: unsupported" };
  }

  try {
    const model = getModelForRole("imageGeneration");
    let prompt = action.args.prompt || "";
    if (!prompt.trim()) {
      return {
        reply: appendReply(action.reply, "⚠️ I need a description of what to generate."),
        actionTaken: "generate_image: missing prompt",
      };
    }

    // Enrich prompt with KB context when kb_scopes is configured
    if (execDef.kb_scopes?.length) {
      const minScore = execDef.kb_min_score ?? DEFAULT_KB_MIN_SCORE;
      prompt = await enrichImagePromptWithKB(prompt, execDef.kb_scopes, minScore);
    }

    const size = action.args.size || execDef.default_size || undefined;
    const quality = action.args.quality || execDef.default_quality || undefined;

    log.info("Generating image", { model, prompt: prompt.slice(0, 100), size, quality });

    const images = await imageGenProvider.generateImage({
      model,
      prompt,
      // biome-ignore lint/suspicious/noExplicitAny: dynamic param from YAML config
      size: size as any,
      // biome-ignore lint/suspicious/noExplicitAny: dynamic param from YAML config
      quality: quality as any,
    });

    if (!images.length || !images[0].base64) {
      return {
        reply: appendReply(action.reply, "⚠️ Image generation returned no results."),
        actionTaken: "generate_image: empty",
      };
    }

    const img = images[0];
    const conversationId = ctx.web?.conversationId;
    const imageRef = await storeGeneratedImage({
      base64: img.base64,
      mediaType: img.mediaType,
      prompt,
      revisedPrompt: img.revisedPrompt,
      model,
      createdBy: ctx.ownerId,
      conversationId,
    });

    const replyText = action.reply || img.revisedPrompt || "Here you go.";
    return {
      reply: replyText,
      actionTaken: "generate_image",
      images: [imageRef],
    };
  } catch (err: unknown) {
    log.error("Image generation failed", { error: (err as Error).message });
    const reply = renderTemplate(
      execDef.reply_error || "⚠️ Image generation failed: {{error}}",
      tplCtx(action, ctx, { error: (err as Error).message }),
    );
    return { reply: appendReply(action.reply, reply), actionTaken: "generate_image: failed" };
  }
}
