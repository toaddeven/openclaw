import { describe, expect, it } from "vitest";
import {
  buildSearchQuery,
  resolveAutoRecallConfig,
  applyRelativeRecencyWeighting,
} from "./auto-recall.js";
import type { MemorySearchResult } from "./types.js";

describe("buildSearchQuery", () => {
  it("extracts user message from feishu format", () => {
    const prompt = [
      "Conversation info (untrusted metadata): ```json",
      '{ "message_id": "om_123" }',
      "```",
      "Sender (untrusted metadata): ```json",
      '{ "id": "ou_abc" }',
      "```",
      "[message_id: om_123] ou_abc123def456: 这个群是做什么的",
    ].join("\n");
    expect(buildSearchQuery(prompt)).toBe("这个群是做什么的");
  });

  it("removes @_all mentions", () => {
    const prompt = "ou_abc123def456: @_all 大家回答一下这个群是做什么的";
    expect(buildSearchQuery(prompt)).toBe("大家回答一下这个群是做什么的");
  });

  it("removes @user mentions", () => {
    const prompt = "ou_abc123def456: @someone 你好";
    expect(buildSearchQuery(prompt)).toBe("你好");
  });

  it("handles empty input", () => {
    expect(buildSearchQuery("")).toBe("");
  });

  it("truncates long messages to 300 chars", () => {
    const long = "a".repeat(500);
    expect(buildSearchQuery(long)).toHaveLength(300);
  });

  it("strips code blocks", () => {
    const prompt = 'some text\n```json\n{"key": "value"}\n```\nactual message';
    expect(buildSearchQuery(prompt)).toBe("actual message");
  });

  it("strips [Replying to:...] tags", () => {
    const prompt = "[Replying to: some previous message] 这是回复内容";
    expect(buildSearchQuery(prompt)).toBe("这是回复内容");
  });

  it("handles chat history metadata", () => {
    const prompt = `Chat history since last reply (untrusted, for context): \`\`\`json [{"sender":"ou_abc"}] \`\`\`
ou_def789abc012: 请帮我查一下`;
    expect(buildSearchQuery(prompt)).toBe("请帮我查一下");
  });
});

describe("resolveAutoRecallConfig", () => {
  it("returns defaults when undefined", () => {
    const config = resolveAutoRecallConfig(undefined);
    expect(config.enabled).toBe(false);
    expect(config.maxResults).toBe(5);
    expect(config.maxInjectedChars).toBe(3000);
    expect(config.minScore).toBe(0.3);
    expect(config.searchTimeoutMs).toBe(3000);
    expect(config.temporalDecay.enabled).toBe(true);
    expect(config.temporalDecay.recencyBoost).toBe(0.5);
  });

  it("respects user config", () => {
    const config = resolveAutoRecallConfig({
      enabled: true,
      maxResults: 10,
      minScore: 0.5,
      searchTimeoutMs: 5000,
      temporalDecay: { recencyBoost: 0.8 },
    });
    expect(config.enabled).toBe(true);
    expect(config.maxResults).toBe(10);
    expect(config.minScore).toBe(0.5);
    expect(config.searchTimeoutMs).toBe(5000);
    expect(config.temporalDecay.recencyBoost).toBe(0.8);
  });

  it("clamps recencyBoost to [0, 1]", () => {
    expect(
      resolveAutoRecallConfig({ temporalDecay: { recencyBoost: 2.0 } }).temporalDecay.recencyBoost,
    ).toBe(1);
    expect(
      resolveAutoRecallConfig({ temporalDecay: { recencyBoost: -0.5 } }).temporalDecay.recencyBoost,
    ).toBe(0);
  });
});

describe("applyRelativeRecencyWeighting", () => {
  const makeResult = (path: string, score: number): MemorySearchResult => ({
    path,
    score,
    startLine: 1,
    endLine: 5,
    snippet: "test",
    source: "memory",
  });

  it("returns results unchanged when only one result", async () => {
    const results = [makeResult("a.md", 0.8)];
    const weighted = await applyRelativeRecencyWeighting(results, 0.5, "/tmp");
    expect(weighted[0].score).toBe(0.8);
  });

  it("returns results unchanged when recencyBoost is 0", async () => {
    const results = [makeResult("a.md", 0.8), makeResult("b.md", 0.6)];
    const weighted = await applyRelativeRecencyWeighting(results, 0, "/tmp");
    expect(weighted[0].score).toBe(0.8);
    expect(weighted[1].score).toBe(0.6);
  });

  it("applies decay based on dated filenames", async () => {
    const results = [
      makeResult("memory/2026-03-15.md", 0.8), // newest
      makeResult("memory/2026-03-10.md", 0.8), // oldest
    ];
    const weighted = await applyRelativeRecencyWeighting(results, 0.5, "/tmp");
    // Newest: 0.8 * 1.0 = 0.8
    expect(weighted[0].score).toBe(0.8);
    // Oldest: 0.8 * 0.5 = 0.4
    expect(weighted[1].score).toBeCloseTo(0.4);
  });

  it("handles equal timestamps without error", async () => {
    const results = [
      makeResult("memory/2026-03-15.md", 0.8),
      makeResult("memory/2026-03-15.md", 0.6),
    ];
    const weighted = await applyRelativeRecencyWeighting(results, 0.5, "/tmp");
    expect(weighted[0].score).toBe(0.8);
    expect(weighted[1].score).toBe(0.6);
  });
});
