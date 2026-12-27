#!/usr/bin/env node
/**
 * Collects a portable post-PR review input from local git + optional QA/evidence artifacts.
 * It does not call GitHub or a model. Fill publication, checks, comments and reviews from the
 * forge adapter (see docs/post-pr-review.md), then run pnpm pr:review.
 */
import fs from "node:fs";
import path from "node:path";
import { argHelpers } from "../lib/args.mjs";
import { absolutePath, DIFF_DIGEST_ALGORITHM, diffEvidence, resolveRefSha } from "../qa/qa-context.mjs";
import { loadReviewProfile } from "../review/profile.mjs";
import { verifyBundle } from "../evidence/bundle.mjs";
import { runTestIntegrity } from "../quality/lib/test-integrity.mjs";

const root = process.cwd();
const { value } = argHelpers();

function fail(message) {
  console.error(message);
  process.exit(1);
}

function readJson(relativePath) {
  const absolute = absolutePath(root, relativePath);
  if (!fs.existsSync(absolute)) return null;
  return JSON.parse(fs.readFileSync(absolute, "utf8"));
}

const profileLoad = loadReviewProfile(root, value("--profile", undefined));
const baseRef = value("--base", profileLoad.profile.baseRef);
const headRef = value("--head", "HEAD");
const out = value("--out", ".ai/workspace/pr-reviews/post-pr-review-input.json");
const prNumber = Number(value("--pr", "0"));
const prUrl = value("--url", "");

const baseSha = resolveRefSha(root, baseRef);
const headSha = resolveRefSha(root, headRef);
const evidence = diffEvidence(root, baseSha, headSha);

const qaManifest = readJson(value("--manifest", ".ai/workspace/qa/outputs/qa-run.json"));
const qaReview = readJson(value("--review", ".ai/workspace/qa/outputs/qa-review.json"));
const provenance = readJson(value("--provenance", ".ai/workspace/qa/outputs/review-provenance.json"));

const implementer = {
  provider: qaManifest?.implementerProvider ?? provenance?.implementer?.provider ?? null,
  model: qaManifest?.implementerModel ?? provenance?.implementer?.model ?? null,
  family: qaManifest?.implementerFamily ?? provenance?.implementer?.family ?? null,
  identity: qaManifest?.implementerIdentity ?? provenance?.implementer?.identity ?? null,
  evidence: "declared",
  verified: false,
};

const reviewerEvidence = qaManifest?.modelVerification === "harness" || provenance?.reviewer?.evidence === "harness"
  ? "harness"
  : qaManifest?.modelVerification === "declared" || provenance?.reviewer?.evidence === "declared"
    ? "declared"
    : null;

const reviewer = {
  provider: qaManifest?.reviewerProvider ?? provenance?.reviewer?.provider ?? null,
  model: qaManifest?.reviewerModel ?? provenance?.reviewer?.model ?? null,
  family: qaManifest?.reviewerFamily ?? provenance?.reviewer?.family ?? null,
  identity: qaManifest?.reviewerIdentity ?? provenance?.reviewer?.identity ?? null,
  evidence: reviewerEvidence,
  verified: reviewerEvidence === "harness",
};

let testIntegrity = readJson(value("--test-integrity", ".quality/test-integrity-report.json"));
if (!testIntegrity && profileLoad.profile.testIntegrity.enabled) {
  testIntegrity = await runTestIntegrity({
    root,
    baseSha,
    headSha,
    settings: profileLoad.profile.testIntegrity,
  });
}

const evidenceBundle = verifyBundle({ root, profile: profileLoad.profile, headSha });

const input = {
  pr: {
    number: Number.isInteger(prNumber) && prNumber > 0 ? prNumber : 0,
    url: prUrl || "",
    baseSha,
    headSha,
  },
  current: { baseSha, headSha },
  diff: {
    complete: true,
    baseSha,
    headSha,
    mergeBaseSha: evidence.mergeBaseSha,
    digest: evidence.diffSha256,
    algorithm: DIFF_DIGEST_ALGORITHM,
    files: evidence.files.map((file) => file.path),
  },
  checks: {
    status: "pending",
    requiredCount: 0,
    items: [],
  },
  comments: [],
  reviews: [],
  review: {
    decision: qaReview?.decision ?? "pass",
    summary: qaReview?.summary ?? "",
    reviewer,
    implementer,
    findings: qaReview?.findings ?? [],
    blocking_findings: qaReview?.blocking_findings ?? [],
    non_blocking_findings: qaReview?.non_blocking_findings ?? [],
    missing_tests: qaReview?.missing_tests ?? [],
  },
  testIntegrity,
  evidenceBundle,
  publication: { status: "pending", url: "", tool: "pr-comment" },
  identityPolicy: {
    independence: profileLoad.profile.identity.independence,
    requireHarnessReviewer: profileLoad.profile.identity.requireHarnessReviewer,
    requireEvidenceBundle: profileLoad.profile.evidence.requiredForPostPr,
  },
};

if (!prNumber || !prUrl) {
  console.error("PR number/url were not supplied; fill pr.number and pr.url before pnpm pr:review.");
}

const outAbsolute = absolutePath(root, out);
fs.mkdirSync(path.dirname(outAbsolute), { recursive: true });
fs.writeFileSync(outAbsolute, `${JSON.stringify(input, null, 2)}\n`);
console.log(JSON.stringify({ written: out, baseSha, headSha, diffSha256: evidence.diffSha256, mergeBaseSha: evidence.mergeBaseSha }, null, 2));

if (!implementer.identity || !reviewer.identity || !reviewerEvidence) {
  fail("Implementer/reviewer identities are incomplete; record them with pnpm qa:record or pnpm qa:run before collecting post-PR evidence.");
}
