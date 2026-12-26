import { afterEach, describe, expect, it } from "vitest";
import { createRepository, removeRepositories } from "./support/temp-repository.js";
import { jsonOutput } from "./support/tool-runner.js";

afterEach(removeRepositories);

type Finding = { severity: string; file: string; problem: string; why_it_matters: string; suggested_fix: string };

function review(overrides: { blocking_findings?: Finding[] } = {}) {
  return {
    score: 95,
    decision: "pass",
    summary: "Reviewed the exact diff.",
    blocking_findings: [],
    missing_tests: [],
    non_blocking_findings: [],
    confidence: "high",
    ...overrides,
  };
}

function preparedRepository(qaReview: object) {
  const repository = createRepository({ "feature.ts": "export const answer = 1;\n" });
  repository.commit("change", { "feature.ts": "export const answer = 2;\n" });
  expect(repository.tool("tools/qa/prepare-qa-input.mjs", ["--base", "HEAD~1", "--head", "HEAD", "--quiet"]).status).toBe(0);
  repository.write({ ".ai/workspace/qa/outputs/qa-review.json": JSON.stringify(qaReview) });
  return repository;
}

function record(repository: ReturnType<typeof preparedRepository>, reviewer: [string, string], implementer: [string, string]) {
  return repository.tool("tools/qa/record-qa-run.mjs", [
    "--reviewer-provider", reviewer[0], "--reviewer-model", reviewer[1],
    "--implementer-provider", implementer[0], "--implementer-model", implementer[1],
  ]);
}

describe("pre-PR gate", () => {
  it("passes a clean review from a different model and reports the identities as declared", () => {
    const repository = preparedRepository(review());

    expect(record(repository, ["qwen", "qwen-coder"], ["openai", "gpt-x"]).status).toBe(0);
    const gate = repository.tool("tools/qa/pre-pr-gate.mjs");

    expect(gate.status).toBe(0);
    expect(gate.stdout).toContain('"identityEvidence": "declared"');
  });

  it("treats identities that differ only by letter case as the same model", () => {
    const repository = preparedRepository(review());

    const recorded = record(repository, ["OpenAI", "GPT-X"], ["openai", "gpt-x"]);

    expect(recorded.status).not.toBe(0);
    expect(repository.tool("tools/qa/pre-pr-gate.mjs").status).not.toBe(0);
  });

  it("requires a provider for both reviewer and implementer", () => {
    const repository = preparedRepository(review());

    const recorded = repository.tool("tools/qa/record-qa-run.mjs", ["--reviewer-model", "gpt-x", "--implementer-model", "other"]);

    expect(recorded.status).not.toBe(0);
  });

  it("rejects declared evidence when harness evidence is required", () => {
    const repository = preparedRepository(review());
    record(repository, ["qwen", "qwen-coder"], ["openai", "gpt-x"]);

    const gate = repository.tool("tools/qa/pre-pr-gate.mjs", ["--require-harness"]);

    expect(gate.status).not.toBe(0);
    expect(jsonOutput(gate).reasons).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "harness_evidence_required" })]),
    );
  });

  it("blocks a passing review that still lists a low-severity blocking finding", () => {
    const blocker = { severity: "P2", file: "feature.ts", problem: "p", why_it_matters: "w", suggested_fix: "f" };
    const repository = preparedRepository(review({ blocking_findings: [blocker] }));
    record(repository, ["qwen", "qwen-coder"], ["openai", "gpt-x"]);

    const gate = repository.tool("tools/qa/pre-pr-gate.mjs");

    expect(gate.status).not.toBe(0);
    const report = repository.readJson<{ passed: boolean }>(".quality/qa-gate-report.json");
    expect(report.passed).toBe(false);
  });

  it("invalidates the review when HEAD moves after QA", () => {
    const repository = preparedRepository(review());
    record(repository, ["qwen", "qwen-coder"], ["openai", "gpt-x"]);
    repository.commit("late change", { "feature.ts": "export const answer = 3;\n" });

    const gate = repository.tool("tools/qa/pre-pr-gate.mjs");

    expect(gate.status).not.toBe(0);
    expect(gate.stderr).toContain("HEAD changed");
  });
});
