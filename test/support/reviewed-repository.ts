import { createRepository, type FileSet, type TempRepository } from "./temp-repository.js";
import { jsonOutput } from "./tool-runner.js";

export const IMPLEMENTER = { provider: "cursor", model: "claude-fable-5-2" };
export const REVIEWER = { provider: "openai-compat", model: "qwen2.5-coder-32b-instruct" };
export const QA_OUTPUTS = ".ai/workspace/qa/outputs";

export type GateReason = { code: string; message: string };
export type GateResult = { status: string; passed: boolean; reasons?: GateReason[]; [key: string]: unknown };

export const FEATURE_TEST = `import { describe, expect, it } from "vitest";
import { answer } from "../src/feature.js";

describe("answer", () => {
  it("is positive", () => {
    expect(answer).toBeGreaterThan(0);
  });
  it("is an integer", () => {
    expect(Number.isInteger(answer)).toBe(true);
  });
});
`;

export function passingReview(overrides: Record<string, unknown> = {}) {
  return {
    score: 92,
    decision: "pass",
    summary: "Reviewed the exact diff against the plan.",
    blocking_findings: [],
    missing_tests: [],
    non_blocking_findings: [
      { severity: "P3", file: "src/feature.ts", problem: "Name could be clearer", why_it_matters: "Readability", suggested_fix: "Rename the constant" },
    ],
    confidence: "high",
    ...overrides,
  };
}

/**
 * A repository with a `main` base, a `feature` branch holding one change, a prepared QA input
 * for `main...feature` and a saved review. The run manifest is not recorded yet.
 */
export function reviewedRepository(options: { base?: FileSet; change?: FileSet; review?: Record<string, unknown> } = {}): TempRepository {
  const repository = createRepository({
    "src/feature.ts": "export const answer = 1;\n",
    "test/feature.test.ts": FEATURE_TEST,
    ...options.base,
  });
  repository.git("checkout", "-q", "-b", "feature");
  repository.commit("change", options.change ?? { "src/feature.ts": "export const answer = 2;\n" });
  const prepared = repository.tool("tools/qa/prepare-qa-input.mjs", [
    "--base", "main", "--head", "HEAD", "--quiet",
    "--implementer-provider", IMPLEMENTER.provider, "--implementer-model", IMPLEMENTER.model,
  ]);
  if (prepared.status !== 0) throw new Error(`qa:prepare failed: ${prepared.stderr}`);
  repository.write({ [`${QA_OUTPUTS}/qa-review.json`]: JSON.stringify(options.review ?? passingReview()) });
  return repository;
}

export function recordReview(repository: TempRepository, reviewer = REVIEWER) {
  return repository.tool("tools/qa/record-qa-run.mjs", ["--reviewer-provider", reviewer.provider, "--reviewer-model", reviewer.model]);
}

export function runGate(repository: TempRepository, args: string[] = []) {
  const result = repository.tool("tools/qa/pre-pr-gate.mjs", args);
  return { exit: result.status, stderr: result.stderr, gate: jsonOutput<GateResult>(result) };
}

export const reasonCodes = (gate: GateResult) => (gate.reasons ?? []).map((reason) => reason.code);
