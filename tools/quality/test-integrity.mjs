#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { argHelpers } from "../lib/args.mjs";
import { absolutePath, resolveRefSha } from "../qa/qa-context.mjs";
import { loadReviewProfile } from "../review/profile.mjs";
import { runTestIntegrity } from "./lib/test-integrity.mjs";

const root = process.cwd();
const { value } = argHelpers();

function describeFinding(finding) {
  const location = finding.line ? `${finding.file}:${finding.line}` : finding.file;
  const marker = finding.blocking ? "BLOCKING" : finding.exception ? "EXCEPTED" : "warning";
  const exception = finding.exception ? ` [exception: ${finding.exception.reason}; approved by ${finding.exception.approvedBy}]` : "";
  return `- ${marker} ${finding.rule} ${location} ${finding.message}${exception}`;
}

try {
  const { profile } = loadReviewProfile(root, value("--profile", undefined));
  const reportPath = value("--report", ".quality/test-integrity-report.json");
  const baseSha = resolveRefSha(root, value("--base", profile.baseRef));
  const headSha = resolveRefSha(root, value("--head", "HEAD"));

  const report = profile.testIntegrity.enabled
    ? await runTestIntegrity({ root, baseSha, headSha, settings: profile.testIntegrity })
    : { schemaVersion: 1, tool: "test-integrity", status: "disabled", baseSha, headSha, summary: { blocking: 0, excepted: 0, warnings: 0 }, findings: [] };

  const reportAbsolute = absolutePath(root, reportPath);
  fs.mkdirSync(path.dirname(reportAbsolute), { recursive: true });
  fs.writeFileSync(reportAbsolute, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));

  for (const finding of report.findings) console.error(describeFinding(finding));
  if (report.status === "fail") {
    console.error(`Test integrity failed: ${report.summary.blocking} blocking finding(s). Restore the checks or record an approved exception.`);
    process.exit(1);
  }
} catch (error) {
  console.error(`Test integrity could not run: ${error.message}`);
  process.exit(1);
}
