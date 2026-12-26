import { afterEach, describe, expect, it } from "vitest";
import { removeRepositories } from "./support/temp-repository.js";
import {
  FEATURE_TEST,
  IMPLEMENTER,
  QA_OUTPUTS,
  REVIEWER,
  passingReview,
  reasonCodes,
  recordReview,
  reviewedRepository,
  runGate,
} from "./support/reviewed-repository.js";

afterEach(removeRepositories);

const MANIFEST = `${QA_OUTPUTS}/qa-run.json`;
const PROVENANCE = `${QA_OUTPUTS}/review-provenance.json`;

type Party = { provider: string; model: string; family: string; evidence: string; verified?: boolean };
type Provenance = {
  status: string;
  reasons: Array<{ code: string }>;
  subject: { baseSha: string; headSha: string; mergeBaseSha: string; diffSha256: string; diffAlgorithm: string; fileCount: number };
  implementer: Party;
  reviewer: Party;
  independence: { independent: boolean; basis: string };
  review: { score: number; decision: string; findings: { blocking: number; nonBlocking: number; bySeverity: Record<string, number> } };
  testIntegrity: { status: string; findings: Array<{ rule: string }> };
  evidenceBundle: { status: string; entries: Array<{ id: string; status: string }> };
};

describe("pre-PR gate provenance", () => {
  it("passes an independent review and records who reviewed exactly which change", () => {
    const repository = reviewedRepository();
    const baseSha = repository.git("rev-parse", "main");
    recordReview(repository);

    const { exit, gate } = runGate(repository);
    const provenance = repository.readJson<Provenance>(PROVENANCE);

    expect(exit).toBe(0);
    expect(gate.status).toBe("PASSED");
    expect(provenance.status).toBe("PASSED");
    expect(provenance.subject).toMatchObject({ baseSha, headSha: repository.head(), mergeBaseSha: baseSha, fileCount: 1 });
    expect(provenance.subject.diffSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(provenance.implementer).toMatchObject({ ...IMPLEMENTER, family: "claude", evidence: "declared" });
    expect(provenance.reviewer).toMatchObject({ ...REVIEWER, family: "qwen", evidence: "declared", verified: false });
    expect(provenance.independence).toMatchObject({ independent: true, basis: "family" });
    expect(provenance.review).toMatchObject({ score: 92, decision: "pass" });
    expect(provenance.review.findings).toMatchObject({ blocking: 0, nonBlocking: 1, bySeverity: { P0: 0, P1: 0, P2: 0, P3: 1 } });
    expect(provenance.testIntegrity.status).toBe("pass");
  });

  it("writes Markdown evidence that states the SHAs, the identities and how they were obtained", () => {
    const repository = reviewedRepository();
    recordReview(repository);

    runGate(repository);
    const markdown = repository.read(`${QA_OUTPUTS}/review-provenance.md`);

    expect(markdown).toContain("PASSED");
    expect(markdown).toContain(repository.head());
    expect(markdown).toContain(repository.git("rev-parse", "main"));
    expect(markdown).toContain(`${IMPLEMENTER.provider}:${IMPLEMENTER.model}`);
    expect(markdown).toContain(`${REVIEWER.provider}:${REVIEWER.model}`);
    expect(markdown).toContain("declared");
  });

  it("is BLOCKED when the reviewer is the implementer's model family, and no manifest edit can hide it", () => {
    const repository = reviewedRepository();
    const recorded = recordReview(repository, { provider: "anthropic", model: "claude-opus-x" });
    const rejected = runGate(repository);

    const forged = repository.readJson<Record<string, unknown>>(MANIFEST);
    repository.write({ [MANIFEST]: JSON.stringify({ ...forged, modelDistinct: true, modelVerification: "declared" }) });
    const afterForgery = runGate(repository);

    expect(recorded.status).not.toBe(0);
    expect(rejected.exit).not.toBe(0);
    expect(rejected.gate.status).toBe("BLOCKED");
    expect(afterForgery.exit).not.toBe(0);
    expect(reasonCodes(afterForgery.gate)).toEqual(["reviewer_not_independent"]);
    expect(repository.readJson<Provenance>(PROVENANCE).status).toBe("BLOCKED");
  });

  it("is BLOCKED when the same model reviews through another provider", () => {
    const repository = reviewedRepository();

    recordReview(repository, { provider: "openrouter", model: `anthropic/${IMPLEMENTER.model}` });

    expect(reasonCodes(runGate(repository).gate)).toEqual(["reviewer_not_independent"]);
  });

  it("is BLOCKED without any recorded review run", () => {
    const repository = reviewedRepository();

    const { exit, gate } = runGate(repository);

    expect(exit).not.toBe(0);
    expect(gate.status).toBe("BLOCKED");
    expect(reasonCodes(gate)).toEqual(["run_manifest_missing"]);
  });

  it("is BLOCKED when the head moves after the review", () => {
    const repository = reviewedRepository();
    recordReview(repository);
    repository.commit("late change", { "src/feature.ts": "export const answer = 3;\n" });

    const { exit, gate, stderr } = runGate(repository);

    expect(exit).not.toBe(0);
    expect(reasonCodes(gate)).toEqual(["head_sha_changed"]);
    expect(stderr).toContain("HEAD changed");
  });

  it("is BLOCKED when the base moves after the review", () => {
    const repository = reviewedRepository();
    recordReview(repository);
    repository.git("checkout", "-q", "main");
    repository.commit("base moves", { "README.md": "moved\n" });
    repository.git("checkout", "-q", "feature");

    const { exit, gate } = runGate(repository);

    expect(exit).not.toBe(0);
    expect(reasonCodes(gate)).toEqual(["base_sha_changed"]);
  });

  it("is BLOCKED when the run manifest was recorded for another diff", () => {
    const repository = reviewedRepository();
    recordReview(repository);
    const manifest = repository.readJson<Record<string, unknown>>(MANIFEST);
    repository.write({ [MANIFEST]: JSON.stringify({ ...manifest, diffSha256: "0".repeat(64) }) });

    expect(reasonCodes(runGate(repository).gate)).toEqual(["run_manifest_stale"]);
  });

  it("is BLOCKED when the review is edited after it was recorded", () => {
    const repository = reviewedRepository({ review: passingReview({ score: 70, decision: "iterate" }) });
    recordReview(repository);
    repository.write({ [`${QA_OUTPUTS}/qa-review.json`]: JSON.stringify(passingReview()) });

    expect(reasonCodes(runGate(repository).gate)).toEqual(["review_changed"]);
  });

  it("is BLOCKED when the review decision is not a pass", () => {
    const repository = reviewedRepository({ review: passingReview({ score: 70, decision: "iterate" }) });
    recordReview(repository);

    expect(reasonCodes(runGate(repository).gate)).toEqual(["qa_gate_failed"]);
  });

  it("is BLOCKED when the profile accepts only a harness-observed reviewer", () => {
    const repository = reviewedRepository({
      base: { "quality/review-profile.json": JSON.stringify({ schemaVersion: 1, baseRef: "main", identity: { requireHarnessReviewer: true } }) },
    });
    recordReview(repository);

    expect(reasonCodes(runGate(repository).gate)).toEqual(["harness_evidence_required"]);
  });

  it("is BLOCKED when the reviewed change weakens a test", () => {
    const repository = reviewedRepository({
      change: {
        "src/feature.ts": "export const answer = 2.5;\n",
        "test/feature.test.ts": FEATURE_TEST.replace("it(\"is an integer\"", "it.skip(\"is an integer\""),
      },
    });
    recordReview(repository);

    const { exit, gate } = runGate(repository);
    const provenance = repository.readJson<Provenance>(PROVENANCE);

    expect(exit).not.toBe(0);
    expect(reasonCodes(gate)).toEqual(["test_integrity_failed"]);
    expect(provenance.testIntegrity.findings.map((finding) => finding.rule)).toEqual(["test-skipped"]);
  });

  it("is BLOCKED until the evidence the profile requires exists for the reviewed head", () => {
    const check = { id: "unit-tests", kind: "unit-tests", command: "node -e \"process.exit(0)\"" };
    const repository = reviewedRepository({
      base: { "quality/review-profile.json": JSON.stringify({ schemaVersion: 1, baseRef: "main", evidence: { requiredForPrePr: true, checks: [check] } }) },
    });
    recordReview(repository);

    const before = runGate(repository);
    repository.tool("tools/evidence/evidence-bundle.mjs", ["collect"]);
    const after = runGate(repository);

    expect(before.exit).not.toBe(0);
    expect(reasonCodes(before.gate)).toEqual(["evidence_bundle_insufficient"]);
    expect(after.exit).toBe(0);
    expect(repository.readJson<Provenance>(PROVENANCE).evidenceBundle.entries).toMatchObject([{ id: "unit-tests", status: "pass" }]);
  });
});
