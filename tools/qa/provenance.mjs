import fs from "node:fs";
import path from "node:path";
import { absolutePath } from "./qa-context.mjs";
import { explainIndependence } from "./model-identity.mjs";

/**
 * Structured provenance written by the pre-PR and post-PR gates. The JSON is the machine
 * contract; the Markdown is ready to paste onto a private PR as durable review evidence.
 */
export function reason(code, message) {
  return { code, message };
}

export function summarizeFindings(review) {
  const blocking = Array.isArray(review?.blocking_findings) ? review.blocking_findings : [];
  const nonBlocking = Array.isArray(review?.non_blocking_findings) ? review.non_blocking_findings : [];
  const bySeverity = { P0: 0, P1: 0, P2: 0, P3: 0 };
  for (const finding of [...blocking, ...nonBlocking]) {
    const severity = finding?.severity;
    if (Object.hasOwn(bySeverity, severity)) bySeverity[severity] += 1;
  }
  return {
    blocking: blocking.length,
    nonBlocking: nonBlocking.length,
    missingTests: Array.isArray(review?.missing_tests) ? review.missing_tests.length : 0,
    bySeverity,
  };
}

function partyEvidence(party, evidence, verified) {
  return {
    identity: party.identity,
    provider: party.provider,
    model: party.model,
    family: party.family,
    familySource: party.familySource,
    evidence,
    verified: verified === true,
  };
}

export function buildProvenance({
  status,
  reasons = [],
  subject,
  implementer,
  reviewer,
  independence,
  identityEvidence,
  review,
  testIntegrity = null,
  evidenceBundle = null,
  profile = null,
}) {
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    status,
    passed: status === "PASSED",
    reasons,
    subject: subject ?? null,
    implementer: implementer ? partyEvidence(implementer, "declared", false) : null,
    reviewer: reviewer
      ? partyEvidence(reviewer, identityEvidence ?? "declared", identityEvidence === "harness")
      : null,
    independence: independence
      ? {
          independent: independence.independent === true,
          basis: independence.basis,
          familyDistinct: independence.familyDistinct === true,
          reasons: independence.reasons ?? [],
        }
      : null,
    review: review
      ? {
          score: review.score ?? null,
          decision: review.decision ?? null,
          confidence: review.confidence ?? null,
          summary: review.summary ?? null,
          findings: summarizeFindings(review),
        }
      : null,
    testIntegrity: testIntegrity
      ? {
          status: testIntegrity.status,
          analysis: testIntegrity.analysis ?? null,
          summary: testIntegrity.summary ?? null,
          findings: (testIntegrity.findings ?? []).map((finding) => ({
            rule: finding.rule,
            severity: finding.severity,
            file: finding.file,
            ...(finding.line ? { line: finding.line } : {}),
            message: finding.message,
            blocking: finding.blocking === true,
            ...(finding.exception ? { exception: finding.exception } : {}),
          })),
        }
      : null,
    evidenceBundle: evidenceBundle
      ? {
          status: evidenceBundle.status,
          reasons: evidenceBundle.reasons ?? [],
          entries: (evidenceBundle.entries ?? []).map((entry) => ({
            id: entry.id,
            kind: entry.kind ?? null,
            status: entry.status,
            source: entry.source ?? null,
            required: entry.required === true,
          })),
        }
      : null,
    profile: profile
      ? {
          path: profile.path,
          sha256: profile.sha256,
          source: profile.source,
          name: profile.profile?.name ?? null,
        }
      : null,
  };
}

function line(rows, label, value) {
  if (value === undefined || value === null || value === "") return;
  rows.push(`- **${label}:** ${value}`);
}

export function renderProvenanceMarkdown(provenance) {
  const rows = [
    `# Review provenance`,
    "",
    `**Status:** ${provenance.status}`,
    "",
  ];

  if ((provenance.reasons ?? []).length > 0) {
    rows.push("## Reasons", "");
    for (const entry of provenance.reasons) rows.push(`- \`${entry.code}\`: ${entry.message}`);
    rows.push("");
  }

  rows.push("## Subject", "");
  if (provenance.subject) {
    line(rows, "Base SHA", `\`${provenance.subject.baseSha}\``);
    line(rows, "Head SHA", `\`${provenance.subject.headSha}\``);
    line(rows, "Merge-base SHA", `\`${provenance.subject.mergeBaseSha}\``);
    line(rows, "Diff SHA-256", `\`${provenance.subject.diffSha256}\``);
    line(rows, "Diff algorithm", `\`${provenance.subject.diffAlgorithm}\``);
    line(rows, "Files changed", String(provenance.subject.fileCount));
  } else {
    rows.push("- Subject SHAs were not established.");
  }
  rows.push("");

  rows.push("## Identities", "");
  if (provenance.implementer) {
    line(rows, "Implementer", `\`${provenance.implementer.identity}\` (family \`${provenance.implementer.family ?? "unknown"}\`, evidence \`${provenance.implementer.evidence}\`)`);
  } else {
    rows.push("- Implementer identity was not established.");
  }
  if (provenance.reviewer) {
    const verified = provenance.reviewer.verified ? "verified by harness" : "declared, not machine-verified";
    line(rows, "Reviewer", `\`${provenance.reviewer.identity}\` (family \`${provenance.reviewer.family ?? "unknown"}\`, evidence \`${provenance.reviewer.evidence}\`, ${verified})`);
  } else {
    rows.push("- Reviewer identity was not established.");
  }
  if (provenance.independence) {
    line(
      rows,
      "Independence",
      provenance.independence.independent
        ? `yes (basis \`${provenance.independence.basis}\`)`
        : `no (${(provenance.independence.reasons ?? []).join(", ") || "failed"})`,
    );
  }
  rows.push("");

  rows.push("## Review", "");
  if (provenance.review) {
    line(rows, "Decision", `\`${provenance.review.decision}\``);
    line(rows, "Score", String(provenance.review.score));
    line(rows, "Confidence", provenance.review.confidence);
    line(rows, "Blocking findings", String(provenance.review.findings.blocking));
    line(rows, "Non-blocking findings", String(provenance.review.findings.nonBlocking));
    if (provenance.review.summary) {
      rows.push("", provenance.review.summary, "");
    }
  } else {
    rows.push("- No review payload was available.", "");
  }

  rows.push("## Guards", "");
  if (provenance.testIntegrity) {
    line(rows, "Test integrity", `\`${provenance.testIntegrity.status}\``);
    const blocking = (provenance.testIntegrity.findings ?? []).filter((finding) => finding.blocking);
    if (blocking.length > 0) {
      for (const finding of blocking) rows.push(`  - \`${finding.rule}\` ${finding.file}: ${finding.message}`);
    }
  } else {
    rows.push("- Test integrity was not evaluated.");
  }
  if (provenance.evidenceBundle) {
    line(rows, "Evidence bundle", `\`${provenance.evidenceBundle.status}\``);
    for (const entry of provenance.evidenceBundle.entries ?? []) {
      rows.push(`  - \`${entry.id}\` [${entry.kind ?? "other"}]: ${entry.status}${entry.required ? " (required)" : ""}`);
    }
  } else {
    rows.push("- Evidence bundle was not required or not evaluated.");
  }
  rows.push("");

  rows.push(
    "## Honesty",
    "",
    "- This report never invents model identities, reviews or approvals.",
    "- `declared` evidence means a person or agent typed the identity; only `harness` means the reviewer identity came from the provider call.",
    "- The implementer identity is always declared: no tool can observe which model wrote the code.",
    "",
  );
  return `${rows.join("\n")}\n`;
}

export function writeProvenance(root, outputDir, provenance) {
  const directory = absolutePath(root, outputDir);
  fs.mkdirSync(directory, { recursive: true });
  const jsonPath = path.join(directory, "review-provenance.json");
  const markdownPath = path.join(directory, "review-provenance.md");
  fs.writeFileSync(jsonPath, `${JSON.stringify(provenance, null, 2)}\n`);
  fs.writeFileSync(markdownPath, renderProvenanceMarkdown(provenance));
  return {
    jsonPath: path.relative(root, jsonPath).replaceAll("\\", "/"),
    markdownPath: path.relative(root, markdownPath).replaceAll("\\", "/"),
  };
}

export function independenceFailureReason(assessment) {
  return reason("reviewer_not_independent", explainIndependence(assessment) || "Reviewer is not independent from the implementer");
}
