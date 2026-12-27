#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyBundle } from "../evidence/bundle.mjs";
import { loadReviewProfile } from "../review/profile.mjs";
import { runTestIntegrity } from "../quality/lib/test-integrity.mjs";
import {
  absolutePath,
  diffEvidence,
  IDENTITY_EVIDENCE,
  qaRuntimeArgs,
  resolveRefSha,
  sha256,
  workingTreeSnapshot,
} from "./qa-context.mjs";
import { assessIndependence } from "./model-identity.mjs";
import {
  buildProvenance,
  independenceFailureReason,
  reason,
  writeProvenance,
} from "./provenance.mjs";

const { root, argValue, contextPath, outputPath, manifestPath } = qaRuntimeArgs();
const requireHarnessFlag = process.argv.includes("--require-harness") || process.env.QA_REQUIRE_HARNESS === "1";
const provenanceDir = argValue("--provenance-dir", path.posix.dirname(outputPath.replaceAll("\\", "/")));
const toolsQaDir = path.dirname(fileURLToPath(import.meta.url));

function runNode(scriptName, args, { inherit = true } = {}) {
  // Resolve sibling scripts from this module's directory so the gate still works when
  // invoked by absolute path against a consumer repository that does not vendor tools/.
  return spawnSync(process.execPath, [path.join(toolsQaDir, scriptName), ...args], {
    cwd: root,
    encoding: "utf8",
    stdio: inherit ? "inherit" : ["ignore", "pipe", "pipe"],
  });
}

function readJsonIfPresent(relativePath) {
  const absolute = absolutePath(root, relativePath);
  if (!fs.existsSync(absolute)) return null;
  return JSON.parse(fs.readFileSync(absolute, "utf8"));
}

function subjectFrom(context, evidence) {
  return {
    baseRef: context.baseRef ?? null,
    headRef: context.headRef ?? null,
    baseSha: evidence.baseSha,
    headSha: evidence.headSha,
    mergeBaseSha: evidence.mergeBaseSha,
    diffSha256: evidence.diffSha256,
    diffAlgorithm: evidence.diffAlgorithm,
    fileCount: evidence.files.length,
  };
}

async function evaluate() {
  const reasons = [];
  let context = null;
  let profileLoad = null;
  let subject = null;
  let independence = null;
  let implementer = null;
  let reviewer = null;
  let identityEvidence = null;
  let review = null;
  let testIntegrity = null;
  let evidenceBundle = null;

  try {
    profileLoad = loadReviewProfile(root, argValue("--profile", undefined));
  } catch (error) {
    reasons.push(reason("review_profile_invalid", error.message));
    return { reasons, profileLoad, subject, independence, implementer, reviewer, identityEvidence, review, testIntegrity, evidenceBundle };
  }

  try {
    context = readJsonIfPresent(contextPath);
    if (!context) {
      reasons.push(reason("qa_context_missing", `Missing QA context ${contextPath}; run pnpm qa:prepare first`));
      return { reasons, profileLoad, subject, independence, implementer, reviewer, identityEvidence, review, testIntegrity, evidenceBundle };
    }
    if (context.schemaVersion !== 1) {
      reasons.push(reason("qa_context_invalid", "Unsupported QA context schema"));
      return { reasons, profileLoad, subject, independence, implementer, reviewer, identityEvidence, review, testIntegrity, evidenceBundle };
    }
  } catch (error) {
    reasons.push(reason("qa_context_invalid", error.message));
    return { reasons, profileLoad, subject, independence, implementer, reviewer, identityEvidence, review, testIntegrity, evidenceBundle };
  }

  const currentHeadSha = resolveRefSha(root, context.headRef ?? "HEAD");
  if (currentHeadSha !== context.headSha) {
    reasons.push(reason("head_sha_changed", `QA invalidated: HEAD changed from ${context.headSha} to ${currentHeadSha}`));
  }

  let currentBaseSha = null;
  try {
    currentBaseSha = resolveRefSha(root, context.baseRef);
  } catch (error) {
    reasons.push(reason("base_sha_unresolvable", error.message));
  }
  if (currentBaseSha && currentBaseSha !== context.baseSha) {
    reasons.push(reason("base_sha_changed", `QA invalidated: base changed from ${context.baseSha} to ${currentBaseSha}`));
  }

  const inputAbsolute = absolutePath(root, context.inputPath);
  if (!fs.existsSync(inputAbsolute)) {
    reasons.push(reason("qa_input_missing", `Missing QA input ${context.inputPath}`));
  } else if (sha256(fs.readFileSync(inputAbsolute, "utf8")) !== context.inputSha256) {
    reasons.push(reason("qa_input_changed", "QA invalidated: QA input changed"));
  }

  const currentSnapshot = workingTreeSnapshot(root);
  for (const key of ["statusSha256", "unstagedDiffSha256", "stagedDiffSha256"]) {
    if (currentSnapshot[key] !== context.workingTree?.[key]) {
      reasons.push(reason("working_tree_changed", `QA invalidated: working tree changed (${key})`));
      break;
    }
  }

  let evidence = null;
  try {
    evidence = diffEvidence(root, context.baseSha, context.headSha);
    subject = subjectFrom(context, evidence);
    if (
      context.mergeBaseSha && context.diffSha256 &&
      (evidence.mergeBaseSha !== context.mergeBaseSha || evidence.diffSha256 !== context.diffSha256)
    ) {
      reasons.push(reason("diff_changed", "QA invalidated: the reviewed diff no longer matches the prepared context"));
    }
  } catch (error) {
    reasons.push(reason("diff_evidence_unavailable", error.message));
  }

  // Stop early when the reviewed subject itself moved; later checks would only add noise.
  if (reasons.some((entry) => ["head_sha_changed", "base_sha_changed", "diff_changed"].includes(entry.code))) {
    return { reasons, profileLoad, subject, independence, implementer, reviewer, identityEvidence, review, testIntegrity, evidenceBundle };
  }

  const manifest = readJsonIfPresent(manifestPath);
  if (!manifest) {
    reasons.push(reason("run_manifest_missing", `Missing QA run manifest ${manifestPath}; run pnpm qa:record or pnpm qa:run`));
  } else {
    if (manifest.schemaVersion !== 1) reasons.push(reason("run_manifest_invalid", "Unsupported QA run manifest schema"));
    if (manifest.headSha !== context.headSha || manifest.inputSha256 !== context.inputSha256) {
      reasons.push(reason("run_manifest_stale", "QA invalidated: run manifest targets another head SHA or QA input"));
    }
    if (
      evidence &&
      (manifest.diffSha256 !== evidence.diffSha256 ||
        manifest.mergeBaseSha !== evidence.mergeBaseSha ||
        manifest.baseSha !== context.baseSha)
    ) {
      reasons.push(reason("run_manifest_stale", "QA invalidated: run manifest targets another diff"));
    }

    independence = assessIndependence(
      {
        provider: manifest.implementerProvider,
        model: manifest.implementerModel,
        family: manifest.implementerFamily,
      },
      {
        provider: manifest.reviewerProvider,
        model: manifest.reviewerModel,
        family: manifest.reviewerFamily,
      },
      profileLoad.profile.identity,
    );
    implementer = independence.implementer;
    reviewer = independence.reviewer;
    if (!independence.independent) reasons.push(independenceFailureReason(independence));

    identityEvidence = manifest.modelVerification;
    // `failed` is the automatic consequence of a non-independent pair; do not double-report it.
    if (!IDENTITY_EVIDENCE.includes(identityEvidence) || (identityEvidence === "failed" && independence.independent)) {
      reasons.push(reason("identity_evidence_missing", "Independent model evidence is missing; do not open the PR"));
    }
    const requireHarness = requireHarnessFlag || profileLoad.profile.identity.requireHarnessReviewer === true;
    if (requireHarness && identityEvidence !== "harness") {
      reasons.push(reason("harness_evidence_required", "Harness evidence is required: run the review with pnpm qa:run"));
    }
  }

  const reviewAbsolute = absolutePath(root, outputPath);
  if (!fs.existsSync(reviewAbsolute)) {
    reasons.push(reason("review_missing", `Missing QA review ${outputPath}`));
  } else if (manifest && manifest.reviewSha256 !== sha256(fs.readFileSync(reviewAbsolute, "utf8"))) {
    reasons.push(reason("review_changed", "QA invalidated: review output changed after model metadata was recorded"));
  } else if (fs.existsSync(reviewAbsolute)) {
    try {
      review = JSON.parse(fs.readFileSync(reviewAbsolute, "utf8"));
    } catch (error) {
      reasons.push(reason("review_invalid", `QA review is not valid JSON: ${error.message}`));
    }
  }

  if (review && !reasons.some((entry) => ["review_changed", "review_invalid"].includes(entry.code))) {
    const validated = runNode("validate-qa-review.mjs", [outputPath], { inherit: false });
    if ((validated.status ?? 1) !== 0) {
      reasons.push(reason("review_invalid", (validated.stderr || validated.stdout || "QA review failed schema validation").trim()));
    } else {
      const gate = runNode("qa-gate.mjs", [outputPath], { inherit: false });
      if ((gate.status ?? 1) !== 0) {
        reasons.push(reason("qa_gate_failed", (gate.stderr || gate.stdout || "QA gate failed").trim().split("\n").at(-1)));
      }
    }
  }

  if (evidence && profileLoad.profile.testIntegrity.enabled) {
    testIntegrity = await runTestIntegrity({
      root,
      baseSha: context.baseSha,
      headSha: context.headSha,
      settings: profileLoad.profile.testIntegrity,
    });
    if (testIntegrity.status === "fail") {
      reasons.push(reason(
        "test_integrity_failed",
        `Test integrity found ${testIntegrity.summary.blocking} blocking finding(s)`,
      ));
    }
  }

  if (profileLoad.profile.evidence.requiredForPrePr) {
    evidenceBundle = verifyBundle({ root, profile: profileLoad.profile, headSha: context.headSha });
    if (evidenceBundle.status !== "sufficient") {
      reasons.push(reason(
        "evidence_bundle_insufficient",
        evidenceBundle.reasons.join(", ") || "Required evidence is missing",
      ));
    }
  } else {
    const existing = readJsonIfPresent(profileLoad.profile.evidence.bundlePath);
    if (existing) evidenceBundle = verifyBundle({ root, profile: profileLoad.profile, headSha: context.headSha });
  }

  return { reasons, profileLoad, subject, independence, implementer, reviewer, identityEvidence, review, testIntegrity, evidenceBundle };
}

const evaluated = await evaluate();
const status = evaluated.reasons.length === 0 ? "PASSED" : "BLOCKED";
const provenance = buildProvenance({
  status,
  reasons: evaluated.reasons,
  subject: evaluated.subject,
  implementer: evaluated.implementer,
  reviewer: evaluated.reviewer,
  independence: evaluated.independence,
  identityEvidence: evaluated.identityEvidence,
  review: evaluated.review,
  testIntegrity: evaluated.testIntegrity,
  evidenceBundle: evaluated.evidenceBundle,
  profile: evaluated.profileLoad,
});
const written = writeProvenance(root, provenanceDir, provenance);

const gate = {
  ...provenance,
  identityEvidence: evaluated.identityEvidence,
  reviewerIdentity: evaluated.reviewer?.identity ?? null,
  implementerIdentity: evaluated.implementer?.identity ?? null,
  headSha: evaluated.subject?.headSha ?? null,
  provenance: written,
  message: status === "PASSED"
    ? (evaluated.identityEvidence === "harness"
      ? "Pre-PR QA gate passed for the exact reviewed worktree; reviewer identity recorded by pnpm qa:run"
      : "Pre-PR QA gate passed for the exact reviewed worktree; model identities are declared, not machine-verified")
    : `Pre-PR QA gate blocked: ${evaluated.reasons.map((entry) => entry.code).join(", ")}`,
};

console.log(JSON.stringify(gate, null, 2));
for (const entry of evaluated.reasons) console.error(`${entry.code}: ${entry.message}`);
if (status !== "PASSED") process.exit(1);
