/**
 * RAPTOR tree builder — recursively clusters and summarizes chunks to build
 * a hierarchical summary tree for multi-level retrieval.
 */

import { v4 as uuidv4 } from "uuid";
import { createLogger } from "../../../shared/logger.js";
import { getModelForRole } from "../../../shared/modelConfig.js";
import type { RaptorConfig, RaptorStatus } from "../../../shared/researchTypes.js";
import { getEmbeddingProvider } from "../embeddings.js";
import { createResearchLLMClient } from "../research/llmClient.js";
import {
  addToKBTable,
  deleteKBSummaries,
  listKBRecordsAtLevel,
  type VectorRecord,
} from "../vectorStore.js";
import { type ClusterInput, kMeansClusters } from "./clusterer.js";
import { getRaptorStatus, saveRaptorStatus } from "./raptorRepo.js";
import { summarizeCluster } from "./summarizer.js";

const log = createLogger("server:kb:raptor:treeBuilder");

const DEFAULT_RAPTOR_CONFIG: RaptorConfig = {
  target_cluster_size: 8,
  min_cluster_size: 5,
  max_levels: 4,
  summary_model: "",
  max_summary_input_tokens: 4000,
};

/**
 * Bumped each time a KB's summaries are discarded because documents were
 * removed. A build compares it with the value it started with to tell whether
 * the chunks it loaded include removed text.
 */
const summaryGenerations = new Map<string, number>();

/**
 * Load all records at a given level from a KB's vector store, with the
 * vectors already stored there (no re-embedding).
 */
async function loadRecordsAtLevel(
  kbId: string,
  level: number,
  totalChunks: number,
): Promise<Array<{ id: string; content: string; vector: number[] }>> {
  const limit = Math.min(Math.max(totalChunks * 2, 1000), 10000); // safety cap
  const records = await listKBRecordsAtLevel(kbId, level, limit);
  log.info("Loaded records at level", { kbId, level, count: records.length });
  return records;
}

/**
 * Build a RAPTOR tree for a knowledge base.
 *
 * Algorithm:
 * 1. Load all level-0 chunks + embeddings
 * 2. While current_level nodes > min_cluster_size:
 *    a. Cluster nodes at current_level using k-means
 *    b. For each cluster, LLM-summarize and embed
 *    c. Store as new records at level = current_level + 1
 *    d. Increment current_level
 * 3. Record tree metadata
 */
export async function buildRaptorTree(
  kbId: string,
  totalChunkCount: number,
  userConfig?: Partial<RaptorConfig>,
): Promise<RaptorStatus> {
  const config = { ...DEFAULT_RAPTOR_CONFIG, ...userConfig };
  const startTime = Date.now();

  // Concurrency guard: check if a build is already in progress
  const existing = await getRaptorStatus(kbId);
  if (existing?.building) {
    log.warn("RAPTOR build already in progress, skipping", { kbId });
    return existing;
  }

  // Taken before any chunks are loaded. If a document is removed during the
  // build, this build's summaries may quote it: delete what it wrote (its own
  // write can land after the removal's delete) and stop. The removal has
  // already scheduled a fresh build.
  const generation = summaryGenerations.get(kbId) ?? 0;
  const stopIfDocumentsRemoved = async (): Promise<void> => {
    if ((summaryGenerations.get(kbId) ?? 0) === generation) return;
    await deleteKBSummaries(kbId);
    throw new Error("Documents were removed during the build; a new build is scheduled");
  };

  // Mark build as in-progress with initial progress info
  await saveRaptorStatus(kbId, {
    built: existing?.built ?? false,
    building: true,
    levels: existing?.levels ?? 0,
    nodes_per_level: existing?.nodes_per_level ?? {},
    total_nodes: existing?.total_nodes ?? 0,
    last_built: existing?.last_built,
    build_duration_ms: existing?.build_duration_ms,
    phase: "Loading chunks",
    current_level: 0,
    build_started_at: new Date(),
  });

  log.info("RAPTOR tree build started", { kbId, config });

  try {
    const embeddingProvider = getEmbeddingProvider();
    // A per-build summary_model wins; otherwise the raptorSummarization role
    // (SOS_RAPTOR_MODEL), which inherits the research model when unset.
    const llm = createResearchLLMClient({
      model: config.summary_model || getModelForRole("raptorSummarization"),
    });

    const nodesPerLevel: Record<number, number> = {};
    let currentLevel = 0;

    // A rebuild replaces the whole tree: drop the previous summary levels
    // first, so old and new summaries never mix (they used to accumulate).
    await deleteKBSummaries(kbId);

    // Load level-0 chunks
    let currentNodes = await loadRecordsAtLevel(kbId, 0, totalChunkCount);
    nodesPerLevel[0] = currentNodes.length;

    if (currentNodes.length === 0) {
      log.warn("No level-0 chunks found, cannot build RAPTOR tree", { kbId });
      const status: RaptorStatus = {
        built: false,
        levels: 0,
        nodes_per_level: {},
        total_nodes: 0,
      };
      await saveRaptorStatus(kbId, status);
      return status;
    }

    let totalNodes = currentNodes.length;

    // Rough estimate of total levels (may shrink as we progress)
    let estimatedTotalLevels = Math.min(
      config.max_levels,
      Math.max(
        1,
        Math.ceil(
          Math.log(currentNodes.length / config.min_cluster_size) /
            Math.log(config.target_cluster_size),
        ),
      ),
    );

    while (currentNodes.length > config.min_cluster_size && currentLevel < config.max_levels) {
      const k = Math.max(1, Math.ceil(currentNodes.length / config.target_cluster_size));

      if (k >= currentNodes.length) {
        // Can't cluster further
        break;
      }

      // Save progress: clustering phase
      await saveRaptorStatus(kbId, {
        built: existing?.built ?? false,
        building: true,
        levels: currentLevel,
        nodes_per_level: nodesPerLevel,
        total_nodes: totalNodes,
        last_built: existing?.last_built,
        current_level: currentLevel,
        estimated_total_levels: estimatedTotalLevels,
        clusters_completed: 0,
        clusters_total: k,
        phase: "Clustering",
        build_started_at: new Date(startTime),
      });

      log.info("RAPTOR clustering level", {
        kbId,
        level: currentLevel,
        nodes: currentNodes.length,
        k,
      });

      // Cluster
      const clusterInputs: ClusterInput[] = currentNodes.map((n) => ({
        id: n.id,
        vector: n.vector,
        content: n.content,
      }));

      const clusters = kMeansClusters(clusterInputs, k);

      // Save progress: entering summarization phase
      const nonEmptyClusters = clusters.filter((c) => c.members.length > 0);
      await saveRaptorStatus(kbId, {
        built: existing?.built ?? false,
        building: true,
        levels: currentLevel,
        nodes_per_level: nodesPerLevel,
        total_nodes: totalNodes,
        last_built: existing?.last_built,
        current_level: currentLevel,
        estimated_total_levels: estimatedTotalLevels,
        clusters_completed: 0,
        clusters_total: nonEmptyClusters.length,
        phase: "Summarizing",
        build_started_at: new Date(startTime),
      });

      // Summarize each cluster; summaries are embedded together after the loop
      // (one batched embedding call per level instead of one per cluster).
      const nextLevelNodes: Array<{ id: string; content: string; vector: number[] }> = [];
      const newRecords: VectorRecord[] = [];
      const pending: Array<{ summaryText: string; childIds: string[] }> = [];
      let clustersCompleted = 0;

      for (const cluster of clusters) {
        if (cluster.members.length === 0) continue;

        // Summarize
        const summaryText = await summarizeCluster(
          cluster.members.map((m) => ({ id: m.id, content: m.content })),
          llm,
          { maxInputTokens: config.max_summary_input_tokens },
        );

        // Each summary is an LLM call: don't keep paying for a doomed build.
        await stopIfDocumentsRemoved();
        clustersCompleted++;

        // Save progress after each cluster summarization
        await saveRaptorStatus(kbId, {
          built: existing?.built ?? false,
          building: true,
          levels: currentLevel,
          nodes_per_level: nodesPerLevel,
          total_nodes: totalNodes,
          last_built: existing?.last_built,
          current_level: currentLevel,
          estimated_total_levels: estimatedTotalLevels,
          clusters_completed: clustersCompleted,
          clusters_total: nonEmptyClusters.length,
          phase: "Summarizing",
          build_started_at: new Date(startTime),
        });

        if (!summaryText.trim()) continue;
        pending.push({ summaryText, childIds: cluster.members.map((m) => m.id) });
      }

      const summaryVectors =
        pending.length > 0 ? await embeddingProvider.embed(pending.map((p) => p.summaryText)) : [];
      for (let i = 0; i < pending.length; i++) {
        const { summaryText, childIds } = pending[i];
        const summaryVector = summaryVectors[i];
        const nodeId = uuidv4();

        const record: VectorRecord = {
          id: nodeId,
          kb_id: kbId,
          source_file: `__raptor_L${currentLevel + 1}__`,
          content: summaryText,
          vector: summaryVector,
          section: `RAPTOR Level ${currentLevel + 1} Summary`,
          page: 0,
          file_path: "",
          parent_dir: "",
          created_at: new Date().toISOString(),
          level: currentLevel + 1,
          children_ids: JSON.stringify(childIds),
        };

        newRecords.push(record);
        nextLevelNodes.push({
          id: nodeId,
          content: summaryText,
          vector: summaryVector,
        });
      }

      // Store new level records
      if (newRecords.length > 0) {
        await addToKBTable(kbId, newRecords);
        await stopIfDocumentsRemoved();
      }

      currentLevel++;
      nodesPerLevel[currentLevel] = nextLevelNodes.length;
      totalNodes += nextLevelNodes.length;
      currentNodes = nextLevelNodes;

      // Re-estimate remaining levels
      if (currentNodes.length <= config.min_cluster_size) {
        estimatedTotalLevels = currentLevel;
      }

      log.info("RAPTOR level built", {
        kbId,
        level: currentLevel,
        nodes: nextLevelNodes.length,
        total_nodes: totalNodes,
      });
    }

    const buildDuration = Date.now() - startTime;

    const status: RaptorStatus = {
      built: true,
      building: false,
      levels: currentLevel + 1,
      nodes_per_level: nodesPerLevel,
      total_nodes: totalNodes,
      last_built: new Date(),
      build_duration_ms: buildDuration,
    };

    await saveRaptorStatus(kbId, status);

    log.info("RAPTOR tree build complete", {
      kbId,
      levels: status.levels,
      total_nodes: totalNodes,
      duration_ms: buildDuration,
    });

    return status;
  } catch (err) {
    // Clear building flag on failure so the user can retry
    log.error("RAPTOR tree build failed", { kbId, error: (err as Error).message });
    await saveRaptorStatus(kbId, {
      built: existing?.built ?? false,
      building: false,
      levels: existing?.levels ?? 0,
      nodes_per_level: existing?.nodes_per_level ?? {},
      total_nodes: existing?.total_nodes ?? 0,
      last_built: existing?.last_built,
      build_duration_ms: existing?.build_duration_ms,
      error_message: (err as Error).message,
    });
    throw err;
  }
}

// ─── Debounced automatic rebuilds ────────────────────────────────

const pendingAutoBuilds = new Map<string, ReturnType<typeof setTimeout>>();

/** Quiet period after the last upload before an automatic rebuild (ms). */
export function raptorAutoBuildDelayMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number.parseInt(env.SOS_RAPTOR_AUTO_BUILD_DELAY_SECONDS ?? "", 10);
  return (Number.isFinite(n) && n >= 0 ? n : 120) * 1000;
}

/**
 * Schedule an automatic RAPTOR rebuild after uploads. Each call restarts the
 * timer, so a burst of uploads leads to one rebuild (a full rebuild costs an
 * LLM call per cluster) instead of one per upload.
 */
export function scheduleRaptorBuild(
  kbId: string,
  getChunkCount: () => Promise<number>,
  delayMs: number = raptorAutoBuildDelayMs(),
): void {
  const previous = pendingAutoBuilds.get(kbId);
  if (previous) clearTimeout(previous);
  const timer = setTimeout(() => {
    pendingAutoBuilds.delete(kbId);
    getChunkCount()
      .then((count) => buildRaptorTree(kbId, count))
      .catch((err: Error) => log.error("Auto-RAPTOR build failed", { kbId, error: err.message }));
  }, delayMs);
  timer.unref?.();
  pendingAutoBuilds.set(kbId, timer);
  log.info("RAPTOR rebuild scheduled", { kbId, delay_ms: delayMs });
}

// ─── Removed documents ───────────────────────────────────────────

/**
 * Delete a KB's RAPTOR summaries (level > 0) after documents are removed.
 * Summaries can quote the removed text, and removing a document is how an
 * owner takes content out of search, so they go now instead of at the next
 * rebuild. They live only in the KB's LanceDB table: the FTS index holds
 * level-0 chunks only. A build already running stops instead of storing
 * summaries of the removed text.
 */
export async function discardRaptorSummaries(kbId: string): Promise<void> {
  // Bump before deleting, so a build that writes after this delete sees it.
  summaryGenerations.set(kbId, (summaryGenerations.get(kbId) ?? 0) + 1);
  await deleteKBSummaries(kbId);
  log.info("RAPTOR summaries discarded after a document removal", { kbId });
}
