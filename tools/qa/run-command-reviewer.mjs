#!/usr/bin/env node
/**
 * Portable command-reviewer adapter (OpenCode / CLI agents / any shell reviewer).
 *
 * Runs a configured command against the prepared QA input, extracts JSON, validates it
 * against the QA review schema, and records the run manifest. The reviewer identity must
 * be declared explicitly; nothing is invented. Fail closed when the command fails, the
 * JSON is invalid, or independence cannot be demonstrated.
 *
 * Example:
 *   pnpm qa:command-reviewer -- --command 'opencode run --model nan/...' \
 *     --reviewer-provider nan --reviewer-model qwen2.5-coder \
 *     --implementer-provider cursor --implementer-model claude-fable-5-2
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { argHelpers } from "../lib/args.mjs";
import { extractJson } from "../lib/json.mjs";
import { ensureDirFor } from "../lib/workspace.mjs";
import { loadReviewProfile } from "../review/profile.mjs";
import { absolutePath, qaRuntimeArgs, readJsonFile, sha256 } from "./qa-context.mjs";
import { explainIndependence } from "./model-identity.mjs";
import { buildRunManifest } from "./run-manifest.mjs";

const { root, argValue, contextPath, outputPath, manifestPath } = qaRuntimeArgs();
const { flag: hasFlag } = argHelpers();

function fail(message) {
  throw new Error(message);
}

const command = argValue("--command", process.env.QA_REVIEWER_COMMAND ?? null);
if (!command) {
  fail("Pass --command '<shell command>' or set QA_REVIEWER_COMMAND. The command receives the QA input path as $QA_INPUT.");
}

const context = readJsonFile(root, contextPath);
const { profile } = loadReviewProfile(root, argValue("--profile", context.profilePath ?? undefined));
const implementerProvider = argValue("--implementer-provider", context.implementerProvider ?? null);
const implementerModel = argValue("--implementer-model", context.implementerModel ?? null);
const implementerFamily = argValue("--implementer-family", context.implementerFamily ?? null);
const reviewerProvider = argValue("--reviewer-provider", process.env.QA_REVIEWER_PROVIDER ?? null);
const reviewerModel = argValue("--reviewer-model", process.env.QA_REVIEWER_MODEL ?? null);
const reviewerFamily = argValue("--reviewer-family", process.env.QA_REVIEWER_FAMILY ?? null);
const reportedModel = argValue("--reported-model", null);
const timeoutSeconds = Number(argValue("--timeout", process.env.QA_REVIEWER_TIMEOUT ?? "1800"));

if (hasFlag("--dry-run")) {
  console.log(JSON.stringify({
    command,
    contextPath,
    inputPath: context.inputPath,
    reviewerProvider,
    reviewerModel,
    implementerProvider,
    implementerModel,
    reportedModel,
  }, null, 2));
  process.exit(0);
}

const inputAbsolute = absolutePath(root, context.inputPath);
if (!fs.existsSync(inputAbsolute)) fail(`Missing QA input ${context.inputPath}`);

const env = {
  ...process.env,
  QA_INPUT: inputAbsolute,
  QA_BASE_SHA: context.baseSha,
  QA_HEAD_SHA: context.headSha,
  QA_MERGE_BASE_SHA: context.mergeBaseSha,
  QA_DIFF_SHA256: context.diffSha256,
};

console.error(`[qa] running command reviewer: ${command}`);
const result = spawnSync(command, {
  cwd: root,
  env,
  encoding: "utf8",
  shell: true,
  timeout: timeoutSeconds * 1000,
  maxBuffer: 20 * 1024 * 1024,
});

if (result.error?.code === "ETIMEDOUT") fail(`Command reviewer timed out after ${timeoutSeconds}s`);
if (result.error) fail(`Command reviewer failed to start: ${result.error.message}`);
if ((result.status ?? 1) !== 0) {
  const detail = (result.stderr || result.stdout || "").trim().split("\n").slice(-20).join("\n");
  fail(`Command reviewer exited ${result.status}${detail ? `:\n${detail}` : ""}`);
}

const raw = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
let review;
try {
  review = extractJson(raw);
} catch (error) {
  fail(`Command reviewer did not return valid JSON: ${error.message}`);
}

ensureDirFor(absolutePath(root, outputPath));
fs.writeFileSync(absolutePath(root, outputPath), `${JSON.stringify(review, null, 2)}\n`);

const effectiveReviewerModel = reportedModel || reviewerModel;
const manifest = buildRunManifest({
  context,
  contextPath,
  outputPath,
  reviewSha256: sha256(fs.readFileSync(absolutePath(root, outputPath), "utf8")),
  implementerProvider,
  implementerModel,
  implementerFamily,
  reviewerProvider,
  reviewerModel: effectiveReviewerModel,
  reviewerFamily,
  identityPolicy: profile.identity,
  // The command ran here; the provider/model identity is still declared unless the operator
  // passes a provider-reported model via --reported-model from the tool's own output.
  modelVerification: reportedModel ? "harness" : "declared",
});

fs.mkdirSync(path.dirname(absolutePath(root, manifestPath)), { recursive: true });
fs.writeFileSync(absolutePath(root, manifestPath), `${JSON.stringify(manifest, null, 2)}\n`);

const validate = spawnSync(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), "validate-qa-review.mjs"), outputPath], {
  cwd: root,
  encoding: "utf8",
});
if ((validate.status ?? 1) !== 0) fail(validate.stderr || validate.stdout || "QA review failed schema validation");

console.log(JSON.stringify({
  recorded: true,
  outputPath,
  reviewerIdentity: manifest.reviewerIdentity,
  implementerIdentity: manifest.implementerIdentity,
  modelVerification: manifest.modelVerification,
  independence: manifest.independence,
  score: review.score,
  decision: review.decision,
}, null, 2));

if (!manifest.independence.independent) {
  fail(`Reviewer is not independent from the implementer: ${explainIndependence(manifest.independence)}`);
}
