/**
 * Portable post-PR review state machine.
 *
 * Provider adapters collect the PR snapshot, diff, checks, comments and reviews.
 * This module evaluates that evidence without calling GitHub, Cursor or any model.
 * Independence and identity verification are computed here; caller-supplied
 * `independent` / `verified` flags are never trusted on their own.
 */
import { assessIndependence } from "../qa/model-identity.mjs";
import { DIFF_DIGEST_ALGORITHM } from "../qa/qa-context.mjs";

export const POST_PR_REVIEW_STATUSES = Object.freeze([
  "APPROVED",
  "CHANGES_REQUESTED",
  "PENDING",
  "BLOCKED",
]);

const pendingValues = new Set(["queued", "in_progress", "pending", "waiting", "requested"]);
const successfulConclusions = new Set(["success", "neutral", "skipped"]);
const identityEvidenceValues = new Set(["harness", "declared"]);

function stringValue(value) {
  return typeof value === "string" ? value.trim() : "";
}

function statusResult(status, reasons, evidence, findings = []) {
  return { schemaVersion: 1, status, reasons, findings, evidence };
}

function normalizeFinding(finding, fallbackSeverity = "P2") {
  const severity = stringValue(finding?.severity) || fallbackSeverity;
  return {
    severity,
    file: stringValue(finding?.file) || "unknown",
    line: Number.isInteger(finding?.line) ? finding.line : null,
    problem: stringValue(finding?.problem ?? finding?.message) || "Unspecified finding",
    whyItMatters: stringValue(finding?.whyItMatters ?? finding?.why_it_matters),
    suggestedFix: stringValue(finding?.suggestedFix ?? finding?.suggested_fix),
    // Blocking findings are always actionable; otherwise P3 is informational unless marked actionable.
    actionable: finding?.actionable === true || (finding?.actionable !== false && severity !== "P3"),
    source: stringValue(finding?.source) || "post-pr-review",
  };
}

function reviewFindings(review) {
  const findings = [];
  for (const finding of review?.findings ?? []) findings.push(normalizeFinding(finding));
  for (const finding of review?.blocking_findings ?? []) {
    findings.push(normalizeFinding({ ...finding, actionable: true }, finding?.severity ?? "P1"));
  }
  for (const finding of review?.non_blocking_findings ?? []) {
    findings.push(normalizeFinding(finding, finding?.severity ?? "P3"));
  }
  for (const missingTest of review?.missing_tests ?? review?.missingTests ?? []) {
    findings.push(normalizeFinding({
      severity: "P2",
      file: "tests",
      problem: String(missingTest),
      whyItMatters: "The PR lacks evidence for this behavior.",
      suggestedFix: "Add or update the corresponding test.",
      actionable: true,
      source: "missing-test",
    }, "P2"));
  }
  return findings;
}

function observedChecks(checks) {
  const items = Array.isArray(checks?.items) ? checks.items : [];
  return items.map((check) => ({
    name: stringValue(check?.name) || "unnamed-check",
    required: check?.required !== false,
    status: stringValue(check?.status).toLowerCase() || "unknown",
    conclusion: stringValue(check?.conclusion).toLowerCase() || "unknown",
    url: stringValue(check?.url ?? check?.detailsUrl) || null,
  }));
}

/** Resolve provider/model from explicit fields or from a `provider:model` identity string. */
function partyFields(party = {}) {
  const identity = stringValue(party.identity);
  const colon = identity.indexOf(":");
  const fromIdentity = colon > 0
    ? { provider: identity.slice(0, colon), model: identity.slice(colon + 1) }
    : { provider: "", model: "" };
  return {
    provider: stringValue(party.provider) || fromIdentity.provider,
    model: stringValue(party.model) || fromIdentity.model,
    family: stringValue(party.family) || null,
  };
}

/**
 * How the identity was obtained. `verified: true` without an evidence field is treated as the
 * legacy harness claim for reviewers and as declared for implementers. An explicit `evidence`
 * value always wins. Unknown values fail closed.
 */
function resolveEvidence(party, role) {
  const explicit = stringValue(party?.evidence).toLowerCase();
  if (explicit) return identityEvidenceValues.has(explicit) ? explicit : "invalid";
  if (party?.verified === true) return role === "reviewer" ? "harness" : "declared";
  return null;
}

function evidenceSummary(input, pr, diff, checks, comments, reviews, reviewer, implementer, independence) {
  return {
    pr: {
      number: pr.number,
      url: pr.url,
      baseSha: pr.baseSha,
      headSha: pr.headSha,
      currentBaseSha: input.current?.baseSha ?? null,
      currentHeadSha: input.current?.headSha ?? null,
    },
    diff: {
      complete: diff.complete === true,
      baseSha: diff.baseSha ?? null,
      headSha: diff.headSha ?? null,
      mergeBaseSha: diff.mergeBaseSha ?? null,
      fileCount: Array.isArray(diff.files) ? diff.files.length : 0,
      digest: stringValue(diff.digest) || null,
      algorithm: stringValue(diff.algorithm) || null,
    },
    checks: {
      status: stringValue(checks.status).toLowerCase() || "unknown",
      requiredCount: checks.requiredCount ?? checks.items?.filter((item) => item.required !== false).length ?? 0,
      items: observedChecks(checks),
    },
    commentsObserved: (Array.isArray(comments) ? comments : []).map((comment) => ({
      id: comment?.id ?? null,
      author: stringValue(comment?.author) || null,
      createdAt: comment?.createdAt ?? null,
      url: stringValue(comment?.url) || null,
    })),
    reviewsObserved: (Array.isArray(reviews) ? reviews : []).map((reviewItem) => ({
      id: reviewItem?.id ?? null,
      author: stringValue(reviewItem?.author) || null,
      state: stringValue(reviewItem?.state).toUpperCase() || "UNKNOWN",
      resolved: reviewItem?.resolved === true,
      submittedAt: reviewItem?.submittedAt ?? null,
      url: stringValue(reviewItem?.url) || null,
    })),
    reviewer: {
      identity: independence.reviewer.identity,
      provider: independence.reviewer.provider,
      model: independence.reviewer.model,
      family: independence.reviewer.family,
      evidence: resolveEvidence(reviewer, "reviewer"),
      verified: resolveEvidence(reviewer, "reviewer") === "harness",
      independent: independence.independent === true,
    },
    implementer: {
      identity: independence.implementer.identity,
      provider: independence.implementer.provider,
      model: independence.implementer.model,
      family: independence.implementer.family,
      evidence: resolveEvidence(implementer, "implementer"),
      verified: false,
    },
    independence: {
      independent: independence.independent === true,
      basis: independence.basis,
      reasons: independence.reasons,
    },
    testIntegrity: input.testIntegrity
      ? { status: stringValue(input.testIntegrity.status).toLowerCase() || null, blocking: input.testIntegrity.summary?.blocking ?? null }
      : null,
    evidenceBundle: input.evidenceBundle
      ? { status: stringValue(input.evidenceBundle.status).toLowerCase() || null, reasons: input.evidenceBundle.reasons ?? [] }
      : null,
  };
}

function digestLooksBound(diff) {
  const digest = stringValue(diff.digest);
  if (!digest) return false;
  const algorithm = stringValue(diff.algorithm);
  const hex = digest.startsWith("sha256:") ? digest.slice("sha256:".length) : digest;
  if (algorithm === DIFF_DIGEST_ALGORITHM || /^[0-9a-f]{64}$/i.test(hex)) {
    return /^[0-9a-f]{64}$/i.test(hex);
  }
  // Legacy free-form digests remain acceptable when no algorithm is claimed.
  return digest.length > 0;
}

export function evaluatePostPrReview(input, policy = {}) {
  const pr = input?.pr ?? {};
  const current = input?.current ?? {};
  const diff = input?.diff ?? {};
  const checks = input?.checks ?? {};
  const review = input?.review ?? {};
  const comments = input?.comments ?? [];
  const reviews = input?.reviews ?? [];
  const reviewer = review.reviewer ?? input?.reviewer ?? {};
  const implementer = review.implementer ?? input?.implementer ?? {};
  const identityPolicy = {
    independence: policy.independence ?? input?.identityPolicy?.independence ?? "family",
    forbiddenReviewerProviders: policy.forbiddenReviewerProviders ?? input?.identityPolicy?.forbiddenReviewerProviders ?? ["mock"],
    families: policy.families ?? input?.identityPolicy?.families ?? {},
  };
  const requireHarness = policy.requireHarnessReviewer === true
    || input?.identityPolicy?.requireHarnessReviewer === true;

  const independence = assessIndependence(partyFields(implementer), partyFields(reviewer), identityPolicy);
  const evidence = evidenceSummary(input ?? {}, pr, diff, checks, comments, reviews, reviewer, implementer, independence);
  const findings = reviewFindings(review);

  if (!Number.isInteger(pr.number) || pr.number < 1 || !stringValue(pr.url)) {
    return statusResult("BLOCKED", ["pr_identity_missing"], evidence, findings);
  }
  if (!/^[0-9a-f]{40}$/i.test(stringValue(pr.baseSha)) || !/^[0-9a-f]{40}$/i.test(stringValue(pr.headSha))) {
    return statusResult("BLOCKED", ["pr_sha_missing"], evidence, findings);
  }
  if (stringValue(current.baseSha) !== pr.baseSha || stringValue(current.headSha) !== pr.headSha) {
    return statusResult("BLOCKED", ["sha_changed_or_stale_evidence"], evidence, findings);
  }
  if (diff.complete !== true || diff.baseSha !== pr.baseSha || diff.headSha !== pr.headSha) {
    return statusResult("BLOCKED", ["complete_diff_evidence_missing"], evidence, findings);
  }
  if (!digestLooksBound(diff)) {
    return statusResult("BLOCKED", ["diff_digest_missing"], evidence, findings);
  }

  const reviewerEvidence = evidence.reviewer.evidence;
  const implementerEvidence = evidence.implementer.evidence;
  if (!independence.reviewer.identity || !reviewerEvidence || reviewerEvidence === "invalid") {
    return statusResult("BLOCKED", ["reviewer_identity_unverified"], evidence, findings);
  }
  if (!independence.implementer.identity || !implementerEvidence || implementerEvidence === "invalid") {
    return statusResult("BLOCKED", ["implementer_identity_unverified"], evidence, findings);
  }
  if (!independence.independent) {
    return statusResult("BLOCKED", ["reviewer_is_not_independent"], evidence, findings);
  }
  if (requireHarness && reviewerEvidence !== "harness") {
    return statusResult("BLOCKED", ["harness_evidence_required"], evidence, findings);
  }
  if (!["pass", "iterate", "stop"].includes(stringValue(review.decision).toLowerCase())) {
    return statusResult("BLOCKED", ["review_decision_missing"], evidence, findings);
  }

  const testIntegrity = input?.testIntegrity;
  if (testIntegrity && stringValue(testIntegrity.status).toLowerCase() === "fail") {
    return statusResult("BLOCKED", ["test_integrity_failed"], evidence, findings);
  }
  const evidenceBundle = input?.evidenceBundle;
  if (evidenceBundle && stringValue(evidenceBundle.status).toLowerCase() === "insufficient") {
    return statusResult("BLOCKED", ["evidence_bundle_insufficient"], evidence, findings);
  }
  if (policy.requireEvidenceBundle === true || input?.identityPolicy?.requireEvidenceBundle === true) {
    if (!evidenceBundle || stringValue(evidenceBundle.status).toLowerCase() !== "sufficient") {
      return statusResult("BLOCKED", ["evidence_bundle_insufficient"], evidence, findings);
    }
  }

  const checkItems = observedChecks(checks);
  const checksStatus = stringValue(checks.status).toLowerCase();
  const requiredChecks = checkItems.filter((check) => check.required);
  if (checksStatus === "failed") {
    return statusResult("BLOCKED", ["required_check_failed"], evidence, findings);
  }
  if (checksStatus === "pending") {
    return statusResult("PENDING", ["required_checks_pending"], evidence, findings);
  }
  if (!["complete", "none"].includes(checksStatus)) {
    return statusResult("BLOCKED", ["checks_status_invalid"], evidence, findings);
  }
  // "complete" must be backed by at least one observed required check; use "none" for a
  // repository that genuinely has no required checks.
  if (checksStatus === "complete" && requiredChecks.length === 0) {
    return statusResult("BLOCKED", ["required_check_evidence_missing"], evidence, findings);
  }
  if (checksStatus === "complete" && requiredChecks.some((check) => !successfulConclusions.has(check.conclusion))) {
    const pending = requiredChecks.some((check) => pendingValues.has(check.status) || pendingValues.has(check.conclusion));
    return statusResult(pending ? "PENDING" : "BLOCKED", [pending ? "required_checks_pending" : "required_check_failed"], evidence, findings);
  }
  if (checksStatus === "none" && Number(checks.requiredCount ?? 0) > 0) {
    return statusResult("BLOCKED", ["required_check_evidence_missing"], evidence, findings);
  }

  const publication = input?.publication ?? {};
  const publicationStatus = stringValue(publication.status).toLowerCase();
  if (publicationStatus !== "published" || !stringValue(publication.url)) {
    return statusResult(publicationStatus === "failed" ? "BLOCKED" : "PENDING", [
      publicationStatus === "failed" ? "review_publication_failed" : "review_evidence_not_published",
    ], evidence, findings);
  }

  const unresolvedExternalChanges = reviews.some((reviewItem) =>
    stringValue(reviewItem?.state).toUpperCase() === "CHANGES_REQUESTED" && reviewItem?.resolved !== true,
  );
  if (stringValue(review.decision).toLowerCase() === "stop") {
    return statusResult("BLOCKED", ["reviewer_stop_decision"], evidence, findings);
  }
  if (stringValue(review.decision).toLowerCase() === "iterate" || unresolvedExternalChanges || findings.some((finding) => finding.actionable)) {
    return statusResult("CHANGES_REQUESTED", [
      ...(stringValue(review.decision).toLowerCase() === "iterate" ? ["reviewer_requested_iteration"] : []),
      ...(unresolvedExternalChanges ? ["existing_changes_requested_review"] : []),
      ...(findings.some((finding) => finding.actionable) ? ["actionable_findings_present"] : []),
    ], evidence, findings);
  }

  return statusResult("APPROVED", ["review_clean_and_checks_complete"], evidence, findings);
}
