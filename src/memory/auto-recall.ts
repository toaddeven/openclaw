/**
 * Auto-recall: automatically search QMD memory before each user message
 * and inject relevant context into the prompt.
 *
 * This implements a RAG-like pattern where memory search happens transparently
 * without requiring the LLM to decide to call the memory_search tool.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import type { OpenClawConfig } from "../config/config.js";
import type { AutoRecallConfig } from "../config/types.memory.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getMemorySearchManager } from "./search-manager.js";
import type { MemorySearchResult } from "./types.js";

const log = createSubsystemLogger("memory");

const DEFAULT_MAX_RESULTS = 5;
const DEFAULT_MAX_INJECTED_CHARS = 3000;
const DEFAULT_MIN_SCORE = 0.3;
const DEFAULT_RECENCY_BOOST = 0.5;

export type ResolvedAutoRecallConfig = {
  enabled: boolean;
  maxResults: number;
  maxInjectedChars: number;
  minScore: number;
  temporalDecay: {
    enabled: boolean;
    /** How much to boost the most recent result relative to the oldest (0-1, default 0.5). */
    recencyBoost: number;
  };
};

export function resolveAutoRecallConfig(
  raw: AutoRecallConfig | undefined,
): ResolvedAutoRecallConfig {
  return {
    enabled: raw?.enabled ?? false,
    maxResults: raw?.maxResults ?? DEFAULT_MAX_RESULTS,
    maxInjectedChars: raw?.maxInjectedChars ?? DEFAULT_MAX_INJECTED_CHARS,
    minScore: raw?.minScore ?? DEFAULT_MIN_SCORE,
    temporalDecay: {
      enabled: raw?.temporalDecay?.enabled ?? true,
      recencyBoost:
        raw?.temporalDecay?.halfLifeDays != null
          ? Math.min(1, Math.max(0, raw.temporalDecay.halfLifeDays / 14))
          : DEFAULT_RECENCY_BOOST,
    },
  };
}

/**
 * Extract a concise search query from user message text.
 * Strips metadata/JSON blocks and keeps the actual user message.
 *
 * IMPORTANT: We pass the cleaned message directly to QMD rather than
 * extracting keywords ourselves. QMD has its own tokenization and query
 * expansion that handles Chinese/multilingual text much better than
 * character-level keyword extraction.
 */
function buildSearchQuery(prompt: string): string {
  // Strip common metadata patterns from feishu/channel messages
  let cleaned = prompt
    .replace(/```json[\s\S]*?```/g, "")
    .replace(/\[message_id:[^\]]*\]/g, "")
    .replace(/Conversation info \(untrusted metadata\):/g, "")
    .replace(/Sender \(untrusted metadata\):/g, "")
    .replace(/\{[\s\S]*?\}/g, "")
    .replace(/Chat history since last reply[\s\S]*?```/g, "")
    .replace(/Replied message[\s\S]*?```/g, "")
    .replace(/\[Replying to:[^\]]*\]/g, "")
    .trim();

  // Extract just the last user message if there are multiple lines
  const lines = cleaned.split("\n").filter((l) => l.trim());
  if (lines.length > 0) {
    // Take the last meaningful line (often the actual user message)
    cleaned = lines[lines.length - 1].trim();
    // Remove sender prefix like "ou_xxx: "
    cleaned = cleaned.replace(/^ou_[a-f0-9]+:\s*/i, "");
    // Remove @mention patterns
    cleaned = cleaned
      .replace(/@_all\s*/g, "")
      .replace(/@\S+\s*/g, "")
      .trim();
  }

  // Pass cleaned message directly to QMD — let QMD handle tokenization
  // Truncate to reasonable length for search
  return cleaned.substring(0, 300);
}

// Date pattern in memory file paths: memory/2026-03-15.md
const DATED_PATH_RE = /(\d{4})-(\d{2})-(\d{2})\.md$/;

/**
 * Get the timestamp of a search result for recency ranking.
 * Priority: date in filename > file mtime.
 */
async function getResultTimestamp(
  result: MemorySearchResult,
  workspaceDir: string,
): Promise<number> {
  // Try to extract date from path (e.g., memory/2026-03-15.md, sessions/xxx.md)
  const dateMatch = DATED_PATH_RE.exec(result.path);
  if (dateMatch) {
    const ts = Date.UTC(Number(dateMatch[1]), Number(dateMatch[2]) - 1, Number(dateMatch[3]));
    if (Number.isFinite(ts)) {
      return ts;
    }
  }

  // Fall back to file mtime
  try {
    const absPath = path.isAbsolute(result.path)
      ? result.path
      : path.resolve(workspaceDir, result.path);
    const stat = await fs.stat(absPath);
    return stat.mtimeMs;
  } catch {
    // If we can't stat, use 0 (oldest)
    return 0;
  }
}

/**
 * Apply relative recency weighting to search results.
 *
 * Instead of absolute day-based decay, this ranks by recency relative
 * to the newest result. The newest result keeps its original score,
 * and older results get their scores reduced proportionally.
 *
 * Formula: finalScore = originalScore * (1 - recencyBoost * relativeAge)
 * where relativeAge = (newestTs - thisTs) / (newestTs - oldestTs), range [0, 1]
 */
async function applyRelativeRecencyWeighting(
  results: MemorySearchResult[],
  recencyBoost: number,
  workspaceDir: string,
): Promise<MemorySearchResult[]> {
  if (results.length <= 1 || recencyBoost <= 0) {
    return results;
  }

  // Get timestamps for all results
  const timestamps = await Promise.all(results.map((r) => getResultTimestamp(r, workspaceDir)));

  const newestTs = Math.max(...timestamps);
  const oldestTs = Math.min(...timestamps);
  const timeSpan = newestTs - oldestTs;

  if (timeSpan <= 0) {
    // All results have the same timestamp, no reweighting needed
    return results;
  }

  return results.map((result, i) => {
    const relativeAge = (newestTs - timestamps[i]) / timeSpan; // 0 = newest, 1 = oldest
    const multiplier = 1 - recencyBoost * relativeAge;
    return {
      ...result,
      score: result.score * multiplier,
    };
  });
}

/**
 * Format search results into a context block for injection.
 */
function formatRecallResults(results: MemorySearchResult[], maxChars: number): string {
  const parts: string[] = [];
  let totalChars = 0;

  for (const result of results) {
    const snippet = result.snippet.trim();
    if (!snippet) {
      continue;
    }

    const header = `[${result.path}${result.startLine ? `#L${result.startLine}` : ""} score=${(result.score * 100).toFixed(0)}%]`;
    const entry = `${header}\n${snippet}`;

    if (totalChars + entry.length > maxChars) {
      const remaining = maxChars - totalChars;
      if (remaining > 100) {
        parts.push(`${header}\n${snippet.substring(0, remaining - header.length - 10)}...`);
      }
      break;
    }

    parts.push(entry);
    totalChars += entry.length;
  }

  if (parts.length === 0) {
    return "";
  }

  return `<auto_recall>\n${parts.join("\n\n")}\n</auto_recall>`;
}

/**
 * Perform auto-recall: search QMD memory with the user's message
 * and return formatted context to inject into the prompt.
 *
 * Returns null if no relevant results found or auto-recall is disabled.
 */
export async function performAutoRecall(params: {
  prompt: string;
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey?: string;
}): Promise<string | null> {
  const config = resolveAutoRecallConfig(params.cfg.memory?.autoRecall);
  if (!config.enabled) {
    return null;
  }

  const query = buildSearchQuery(params.prompt);
  if (!query || query.length < 2) {
    return null;
  }

  try {
    const { manager } = await getMemorySearchManager({
      cfg: params.cfg,
      agentId: params.agentId,
    });

    if (!manager) {
      log.debug("auto-recall: no memory manager available");
      return null;
    }

    let results = await manager.search(query, {
      maxResults: config.maxResults * 2, // fetch extra for post-filter
      minScore: config.minScore,
      sessionKey: params.sessionKey,
    });

    if (!results || results.length === 0) {
      log.debug(`auto-recall: no results for query "${query}"`);
      return null;
    }

    // Apply relative recency weighting: newest results rank higher
    if (config.temporalDecay.enabled) {
      const workspaceDir = resolveAgentWorkspaceDir(params.cfg, params.agentId);
      results = await applyRelativeRecencyWeighting(
        results,
        config.temporalDecay.recencyBoost,
        workspaceDir,
      );

      // Re-sort by weighted score
      results.sort((a, b) => b.score - a.score);
    }

    // Filter by min score after weighting and limit results
    results = results.filter((r) => r.score >= config.minScore).slice(0, config.maxResults);

    if (results.length === 0) {
      log.debug("auto-recall: all results below minScore after recency weighting");
      return null;
    }

    const formatted = formatRecallResults(results, config.maxInjectedChars);
    if (!formatted) {
      return null;
    }

    log.info(
      `auto-recall: injected ${results.length} results (${formatted.length} chars) for query "${query}"`,
    );
    return formatted;
  } catch (err) {
    // Auto-recall should never block the conversation
    log.warn(`auto-recall failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}
