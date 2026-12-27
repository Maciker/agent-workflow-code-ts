#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { loadReviewProfile } from "../review/profile.mjs";
import { evaluatePostPrReview, POST_PR_REVIEW_STATUSES } from "./post-pr-review-state.mjs";

function value(flag, fallback = null) {
  const index = process.argv.indexOf(flag);
  return index === -1 ? fallback : process.argv[index + 1] ?? fallback;
}
function has(flag) { return process.argv.includes(flag); }
function resolvePath(valuePath) { return path.isAbsolute(valuePath) ? valuePath : path.join(process.cwd(), valuePath); }
function fail(message) { console.error(message); process.exit(1); }

const inputPath = value("--input");
if (!inputPath) fail("Usage: pnpm pr:review -- --input <json> [--report <json>] [--markdown <md>] [--profile <json>] [--require-approved]");
const inputAbsolute = resolvePath(inputPath);
if (!fs.existsSync(inputAbsolute)) fail("Missing post-PR review input: " + inputPath);

let input;
try { input = JSON.parse(fs.readFileSync(inputAbsolute, "utf8")); }
catch (error) { fail("Invalid post-PR review input: " + error.message); }

let policy = {};
try {
  const loaded = loadReviewProfile(process.cwd(), value("--profile", undefined));
  policy = {
    independence: loaded.profile.identity.independence,
    forbiddenReviewerProviders: loaded.profile.identity.forbiddenReviewerProviders,
    families: loaded.profile.identity.families,
    requireHarnessReviewer: loaded.profile.identity.requireHarnessReviewer,
    requireEvidenceBundle: loaded.profile.evidence.requiredForPostPr,
  };
} catch (error) {
  fail(error.message);
}

const reportPath = value("--report", ".ai/workspace/pr-reviews/post-pr-review.json");
const reportAbsolute = resolvePath(reportPath);
const evaluated = evaluatePostPrReview(input, policy);
const report = { ...evaluated, generatedAt: new Date().toISOString(), inputPath };
fs.mkdirSync(path.dirname(reportAbsolute), { recursive: true });
fs.writeFileSync(reportAbsolute, JSON.stringify(report, null, 2) + "\n");

const markdownPath = value("--markdown", reportPath.replace(/\.json$/i, ".md"));
if (markdownPath) {
  const markdownAbsolute = resolvePath(markdownPath);
  const markdown = [
    `# Post-PR review`,
    "",
    `**Status:** ${report.status}`,
    "",
    ...(report.reasons ?? []).map((code) => `- \`${code}\``),
    "",
    "## Evidence",
    "",
    `- PR: ${report.evidence?.pr?.url ?? "(missing)"}`,
    `- Base SHA: \`${report.evidence?.pr?.baseSha ?? ""}\``,
    `- Head SHA: \`${report.evidence?.pr?.headSha ?? ""}\``,
    `- Diff digest: \`${report.evidence?.diff?.digest ?? ""}\``,
    `- Reviewer: \`${report.evidence?.reviewer?.identity ?? ""}\` (${report.evidence?.reviewer?.evidence ?? "unknown"})`,
    `- Implementer: \`${report.evidence?.implementer?.identity ?? ""}\` (${report.evidence?.implementer?.evidence ?? "unknown"})`,
    `- Independence: ${report.evidence?.independence?.independent ? "yes" : "no"}`,
    "",
    "Do not merge while the status is PENDING, BLOCKED or CHANGES_REQUESTED.",
    "",
  ].join("\n");
  fs.mkdirSync(path.dirname(markdownAbsolute), { recursive: true });
  fs.writeFileSync(markdownAbsolute, markdown);
  report.markdownPath = path.relative(process.cwd(), markdownAbsolute).replaceAll("\\", "/");
}

console.log(JSON.stringify(report, null, 2));

if (!POST_PR_REVIEW_STATUSES.includes(report.status)) fail("Unknown post-PR review status: " + report.status);
// Fail closed: BLOCKED and CHANGES_REQUESTED are never success. PENDING stays exit 0 so
// callers can wait for checks/publication. --require-approved demands APPROVED.
if (report.status === "BLOCKED" || report.status === "CHANGES_REQUESTED") process.exitCode = 1;
if (has("--require-approved") && report.status !== "APPROVED") process.exitCode = 1;
