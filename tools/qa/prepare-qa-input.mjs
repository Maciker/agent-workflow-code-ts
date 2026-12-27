#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { argHelpers } from "../lib/args.mjs";
import { loadReviewProfile } from "../review/profile.mjs";
import { diffEvidence, resolveRefSha, sha256, workingTreeSnapshot } from "./qa-context.mjs";

const root = process.cwd();
const { valueLoose: argValue, flag: hasFlag } = argHelpers();

const profilePath = argValue("--profile", undefined);
const { profile } = loadReviewProfile(root, profilePath);
const base = argValue("--base", profile.baseRef ?? "origin/main");
const head = argValue("--head", "HEAD");
const out = argValue("--out", ".ai/workspace/qa/inputs/qa-input.md");
const prd = argValue("--prd", undefined);
const plan = argValue("--plan", undefined);
const summary = argValue("--summary", undefined);
const review = argValue("--review", undefined);
const contextPath = argValue("--context", ".ai/workspace/qa/inputs/qa-context.json");
// Declare the model that wrote the change. AI_PROVIDER/AI_MODEL configure the harness client,
// which is usually not the implementing agent, so they are not used as a fallback.
const implementerProvider = argValue("--implementer-provider", null);
const implementerModel = argValue("--implementer-model", null);
const implementerFamily = argValue("--implementer-family", null);

function readOptional(filePath) {
  if (!filePath) return "";
  const absolute = path.isAbsolute(filePath) ? filePath : path.join(root, filePath);
  if (!fs.existsSync(absolute)) return `Missing file: ${filePath}\n`;
  return fs.readFileSync(absolute, "utf8");
}

function runGit(argsForGit, fallback) {
  try {
    return execFileSync("git", argsForGit, { cwd: root, encoding: "utf8", maxBuffer: 50 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    return fallback ?? `git ${argsForGit.join(" ")} failed: ${error.message}\n`;
  }
}

function section(title, body) {
  const content = String(body ?? "").trim();
  if (!content) return "";
  return `\n## ${title}\n\n${content}\n`;
}

const baseSha = resolveRefSha(root, base);
const headSha = resolveRefSha(root, head);
const evidence = diffEvidence(root, baseSha, headSha);
const prompt = readOptional(".ai/prompts/qa-cross-model.md");
const agents = readOptional("AGENTS.md");
const qualityReport = readOptional(".quality/ratchet-report.json");
const status = runGit(["status", "--short"], "Git status unavailable.\n");
const changedFiles = runGit(["diff", "--name-status", `${base}...${head}`], "Changed files unavailable.\n");
const diff = runGit(["diff", "--no-ext-diff", "--unified=80", `${base}...${head}`], "Diff unavailable. Make sure the base ref exists locally.\n");
const commits = runGit(["log", "--oneline", `${base}..${head}`], "Commit list unavailable.\n");

const output = `# Cross-model QA input

Generated at: ${new Date().toISOString()}
Base ref: \`${base}\` (\`${baseSha}\`)
Head ref: \`${head}\` (\`${headSha}\`)
Merge-base: \`${evidence.mergeBaseSha}\`
Diff SHA-256 (\`${evidence.diffAlgorithm}\`): \`${evidence.diffSha256}\`

${section("QA reviewer instructions", prompt)}
${section("Repository guardrails", agents)}
${section("PRD", readOptional(prd))}
${section("Approved plan", readOptional(plan))}
${section("Execution summary", readOptional(summary))}
${section("Previous review", readOptional(review))}
${section("Git status", `\`\`\`text\n${status.trim()}\n\`\`\``)}
${section("Commits", `\`\`\`text\n${commits.trim()}\n\`\`\``)}
${section("Changed files", `\`\`\`text\n${changedFiles.trim()}\n\`\`\``)}
${section("Ratchet report", qualityReport ? `\`\`\`json\n${qualityReport.trim()}\n\`\`\`` : "No ratchet report found.")}
${section("Diff", `\`\`\`diff\n${diff.trim()}\n\`\`\``)}

Return JSON only, using the schema in the instructions above.
`;

const absoluteOut = path.isAbsolute(out) ? out : path.join(root, out);
fs.mkdirSync(path.dirname(absoluteOut), { recursive: true });
fs.writeFileSync(absoluteOut, output);

const contextAbsolute = path.isAbsolute(contextPath) ? contextPath : path.join(root, contextPath);
fs.mkdirSync(path.dirname(contextAbsolute), { recursive: true });
fs.writeFileSync(contextAbsolute, `${JSON.stringify({
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  baseRef: base,
  baseSha,
  headRef: head,
  headSha,
  mergeBaseSha: evidence.mergeBaseSha,
  diffSha256: evidence.diffSha256,
  diffAlgorithm: evidence.diffAlgorithm,
  fileCount: evidence.files.length,
  inputPath: out,
  inputSha256: sha256(output),
  workingTree: workingTreeSnapshot(root),
  implementerProvider: implementerProvider || null,
  implementerModel: implementerModel || null,
  implementerFamily: implementerFamily || null,
  profilePath: profilePath || null,
}, null, 2)}\n`);

if (!hasFlag("--quiet")) {
  console.log(`QA input written to ${path.relative(root, absoluteOut)}`);
  if (!implementerProvider || !implementerModel) {
    console.log("Implementer identity not declared; pass --implementer-provider and --implementer-model here or to pnpm qa:record.");
  }
  console.log("Send this file to a different model than the implementer, then save the JSON response to .ai/workspace/qa/outputs/qa-review.json");
}
