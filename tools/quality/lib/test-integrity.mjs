import { changedFiles, diffEvidence, readBlob } from "../../qa/qa-context.mjs";
import { matchesAny } from "../../review/profile.mjs";
import { analyzeSource, isAnalyzableSource, loadCompiler } from "./test-source-analysis.mjs";

/**
 * Anti-false-green guard. It compares the merge-base with the head and reports changes that make
 * the checks easier to pass without making the code better: skipped, focused or deleted tests,
 * removed assertions, relaxed thresholds and timeouts, new suppressions, grown baselines and
 * check bypasses. A finding blocks unless a committed exception documents it.
 */
const LOWER_IS_WEAKER = ["lines", "branches", "functions", "statements", "pass_score", "passScore", "retry_score_min", "retryScoreMin", "min_score", "minScore", "fail_under", "failUnder", "break"];
const HIGHER_IS_WEAKER = [
  "timeout", "testTimeout", "hookTimeout", "teardownTimeout", "timeoutMs", "actionTimeout", "navigationTimeout",
  "retries", "retry", "maxDiffPixels", "maxDiffPixelRatio", "failureThreshold", "threshold", "minTokens", "minLines",
  "max-warnings", "maxWarnings",
];
const MUTATION_SCORE_KEYS = ["high", "low"];

const BYPASS_PATTERNS = [
  { label: "`continue-on-error: true`", pattern: /continue-on-error:\s*true/g },
  { label: "`continueOnError: true`", pattern: /continueOnError:\s*true/g },
  { label: "`allow_failure: true`", pattern: /allow_failure:\s*true/g },
  { label: "`|| true`", pattern: /\|\|\s*true\b/g },
  { label: "`passWithNoTests`", pattern: /passWithNoTests/g },
  { label: "`--no-verify`", pattern: /--no-verify\b/g },
  { label: "`HUSKY=0`", pattern: /\bHUSKY=0\b/g },
];

const directive = (source) => new RegExp(`^(?:\\/\\/+|\\/\\*+|#+|<!--)\\s*(${source})`, "i");
const SUPPRESSION_DIRECTIVES = [
  directive("eslint-disable(?:-next-line|-line)?"),
  directive("@ts-(?:ignore|expect-error|nocheck)"),
  directive("(?:istanbul|c8|v8) ignore"),
  directive("biome-ignore"),
  directive("stryker disable"),
  directive("nosemgrep"),
  directive("nosonar"),
];
const TEXT_SUPPRESSION_PATTERN = /(?:\/\/|\/\*|#|<!--)\s*(?:eslint-disable|@ts-(?:ignore|expect-error|nocheck)|(?:istanbul|c8|v8) ignore|biome-ignore|stryker disable|nosemgrep|nosonar)[^\n]*/gi;
const TEXT_SUPPRESSION_EXTENSIONS = [".vue", ".svelte", ".astro", ".yml", ".yaml", ".py", ".sh"];

const EXCEPTABLE_RULES = Object.freeze([
  "test-file-removed", "tests-removed", "test-skipped", "test-focused", "assertions-removed",
  "threshold-relaxed", "threshold-removed", "timeout-relaxed", "suppression-added", "baseline-grown", "check-bypass-added",
]);

const countOf = (text, pattern) => (String(text ?? "").match(pattern) ?? []).length;
const quoteList = (items, limit = 5) => {
  const shown = items.slice(0, limit).map((item) => `"${item}"`).join(", ");
  return items.length > limit ? `${shown} and ${items.length - limit} more` : shown;
};

function compareTestAnalyses(file, base, head) {
  const findings = [];
  const add = (rule, message, line) => findings.push({ rule, severity: "error", file, ...(line ? { line } : {}), message });

  if (head.counts.focused > base.counts.focused) {
    const where = head.focusedLabels[0];
    add("test-focused", `Focused tests went from ${base.counts.focused} to ${head.counts.focused}${where ? ` (${where.label})` : ""}; a focused test hides every other test in the file.`, where?.line);
  }

  if (head.counts.skipped > base.counts.skipped) {
    const baseSkipped = new Set(base.tests.filter((test) => test.skipped).map((test) => test.key));
    const newlySkipped = head.tests.filter((test) => test.skipped && !baseSkipped.has(test.key)).map((test) => test.key);
    const where = head.skippedLabels.at(-1);
    const names = newlySkipped.length > 0 ? `: ${quoteList(newlySkipped)}` : "";
    add("test-skipped", `Skipped, conditional or expected-to-fail tests went from ${base.counts.skipped} to ${head.counts.skipped}${where ? ` (${where.label})` : ""}${names}.`, where?.line);
  }

  const headByKey = new Map(head.tests.map((test) => [test.key, test]));
  if (head.counts.tests < base.counts.tests) {
    const missing = base.tests.filter((test) => !headByKey.has(test.key)).map((test) => test.key);
    const names = missing.length > 0 ? `: ${quoteList(missing)}` : "";
    add("tests-removed", `Test cases went from ${base.counts.tests} to ${head.counts.tests}${names}.`);
  }

  for (const baseTest of base.tests) {
    const headTest = headByKey.get(baseTest.key);
    if (!headTest || headTest.skipped || headTest.assertions >= baseTest.assertions) continue;
    add("assertions-removed", `"${baseTest.key}": assertions went from ${baseTest.assertions} to ${headTest.assertions}.`, headTest.line);
  }

  const attributed = findings.some((finding) => ["assertions-removed", "tests-removed"].includes(finding.rule));
  if (!attributed && head.counts.assertions < base.counts.assertions) {
    add("assertions-removed", `Assertions in the file went from ${base.counts.assertions} to ${head.counts.assertions}.`);
  }

  if (head.counts.timeouts > base.counts.timeouts) {
    add("timeout-relaxed", `Test timeout overrides went from ${base.counts.timeouts} to ${head.counts.timeouts}.`);
  }
  return findings;
}

function numericValues(text, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");
  const pattern = new RegExp(`(?<![\\w-])(?:["']?${escaped}["']?\\s*[:=]\\s*|--${escaped}[ =])(-?\\d[\\d_]*(?:\\.\\d+)?)`, "g");
  return [...String(text ?? "").matchAll(pattern)].map((match) => Number(match[1].replaceAll("_", "")));
}

function compareNumericSettings(file, baseText, headText, { includeLowerIsWeaker }) {
  const findings = [];
  const add = (rule, message) => findings.push({ rule, severity: "error", file, message });
  const lowerKeys = includeLowerIsWeaker ? [...LOWER_IS_WEAKER, ...(/stryker/i.test(file) ? MUTATION_SCORE_KEYS : [])] : [];

  for (const key of lowerKeys) {
    const before = numericValues(baseText, key);
    const after = numericValues(headText, key);
    if (after.length < before.length) {
      add("threshold-removed", `\`${key}\` was set ${before.length} time(s) and is now set ${after.length} time(s); a removed threshold stops enforcing it.`);
      continue;
    }
    before.forEach((value, index) => {
      if (after[index] < value) add("threshold-relaxed", `${key}: ${value} -> ${after[index]} lowers a required minimum.`);
    });
  }

  for (const key of HIGHER_IS_WEAKER) {
    const before = numericValues(baseText, key);
    const after = numericValues(headText, key);
    if (before.length !== after.length) continue;
    before.forEach((value, index) => {
      if (after[index] <= value) return;
      const rule = /timeout/i.test(key) ? "timeout-relaxed" : "threshold-relaxed";
      add(rule, `${key}: ${value} -> ${after[index]} makes the check easier to pass.`);
    });
  }
  return findings;
}

function compareBypasses(file, baseText, headText) {
  const findings = [];
  for (const { label, pattern } of BYPASS_PATTERNS) {
    const before = countOf(baseText, pattern);
    const after = countOf(headText, pattern);
    if (after > before) {
      findings.push({ rule: "check-bypass-added", severity: "error", file, message: `${label} went from ${before} to ${after} occurrence(s); it lets a failing check pass.` });
    }
  }
  return findings;
}

function suppressionsIn(analysis, text, file) {
  if (analysis?.comments) {
    return analysis.comments.filter((comment) => SUPPRESSION_DIRECTIVES.some((pattern) => pattern.test(comment.text.trim())));
  }
  const scanRawText = isAnalyzableSource(file) || TEXT_SUPPRESSION_EXTENSIONS.some((extension) => file.endsWith(extension));
  if (!scanRawText) return [];
  return [...String(text ?? "").matchAll(TEXT_SUPPRESSION_PATTERN)].map((match) => ({ line: undefined, text: match[0] }));
}

/** A suppression is documented when it carries a reason: `-- why`, or text after a TypeScript directive. */
function isDocumentedSuppression(comment) {
  const text = comment.replace(/\*\/\s*$/, "").replace(/-->\s*$/, "").trim();
  if (/--\s*\S.{2,}/.test(text.replace(/^<!--/, ""))) return true;
  const afterTypeScriptDirective = text.match(/@ts-(?:ignore|expect-error|nocheck)\b[\s:]*(.*)$/i);
  if (afterTypeScriptDirective) return afterTypeScriptDirective[1].trim().length >= 3;
  const afterColon = text.match(/(?:biome-ignore|nosemgrep|ignore\s+(?:next|file|if|else|start)?)\s*[^:]*:\s*(.*)$/i);
  return Boolean(afterColon && afterColon[1].trim().length >= 3);
}

function compareSuppressions(file, baseSuppressions, headSuppressions) {
  const added = headSuppressions.length - baseSuppressions.length;
  if (added <= 0) return [];
  const known = new Map();
  for (const suppression of baseSuppressions) known.set(suppression.text, (known.get(suppression.text) ?? 0) + 1);
  const fresh = [];
  for (const suppression of headSuppressions) {
    const remaining = known.get(suppression.text) ?? 0;
    if (remaining > 0) known.set(suppression.text, remaining - 1);
    else fresh.push(suppression);
  }
  return fresh.slice(0, added).map((suppression) => {
    const documented = isDocumentedSuppression(suppression.text);
    const shown = suppression.text.replace(/\s+/g, " ").slice(0, 120);
    return {
      rule: "suppression-added",
      severity: documented ? "warning" : "error",
      file,
      ...(suppression.line ? { line: suppression.line } : {}),
      message: documented
        ? `New documented suppression: ${shown}`
        : `New suppression without a reason: ${shown}. Add the reason after \`--\` or remove the suppression.`,
    };
  });
}

function parseJsonList(text) {
  if (text === null) return [];
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function compareBaseline(file, baseText, headText) {
  const before = parseJsonList(baseText);
  const after = parseJsonList(headText);
  if (after === null || before === null) return [];
  const identity = (entry) => (entry && typeof entry === "object" && entry.fingerprint ? String(entry.fingerprint) : JSON.stringify(entry));
  const known = new Set(before.map(identity));
  const added = after.filter((entry) => !known.has(identity(entry)));
  if (added.length === 0) return [];
  return [{ rule: "baseline-grown", severity: "error", file, message: `${added.length} accepted finding(s) were added to the quality baseline (${before.length} -> ${after.length}). Baselines only shrink.` }];
}

function readExceptions(text, file) {
  if (text === null) return { exceptions: [], problems: [] };
  const list = parseJsonList(text);
  if (list === null) return { exceptions: [], problems: [`${file} must be a JSON array of exceptions`] };
  const exceptions = [];
  const problems = [];
  list.forEach((entry, index) => {
    const missing = ["rule", "file", "reason", "approvedBy"].filter((key) => typeof entry?.[key] !== "string" || entry[key].trim() === "");
    if (missing.length > 0) problems.push(`${file}[${index}] is missing ${missing.join(", ")}`);
    else if (!EXCEPTABLE_RULES.includes(entry.rule)) problems.push(`${file}[${index}] names the unknown rule "${entry.rule}"`);
    else exceptions.push(entry);
  });
  return { exceptions, problems };
}

function applyExceptions(findings, headExceptions, baseExceptions) {
  const knownBefore = new Set(baseExceptions.map((entry) => JSON.stringify(entry)));
  return findings.map((finding) => {
    const blocking = finding.severity === "error";
    const exception = blocking ? headExceptions.find((entry) => entry.rule === finding.rule && matchesAny(finding.file, [entry.file])) : undefined;
    if (!exception) return { ...finding, blocking };
    return {
      ...finding,
      blocking: false,
      exception: {
        reason: exception.reason,
        approvedBy: exception.approvedBy,
        ...(exception.evidence ? { evidence: exception.evidence } : {}),
        addedInDiff: !knownBefore.has(JSON.stringify(exception)),
      },
    };
  });
}

function removedTestFileFinding(file, baseAnalysis) {
  const count = baseAnalysis.counts.tests;
  const detail = count > 0 ? ` with ${count} test case(s)` : "";
  return { rule: "test-file-removed", severity: "error", file, message: `Test file${detail} was deleted or moved out of the test paths.` };
}

/**
 * Runs the guard for `baseSha..headSha` (compared from their merge-base) and returns the report.
 * Everything is read from git objects, so the working tree does not influence the result.
 */
export async function runTestIntegrity({ root, baseSha, headSha, settings }) {
  const evidence = diffEvidence(root, baseSha, headSha);
  const compiler = await loadCompiler();
  const files = changedFiles(root, evidence.mergeBaseSha, headSha);
  const isTestFile = (file) => matchesAny(file, settings.testFilePatterns);
  const findings = [];
  let testFilesAnalyzed = 0;

  for (const change of files) {
    const baseText = change.status === "A" ? null : readBlob(root, evidence.mergeBaseSha, change.previousPath);
    const headText = change.status === "D" ? null : readBlob(root, headSha, change.path);
    const analyzable = isAnalyzableSource(change.path);
    const baseAnalysis = analyzable ? analyzeSource(compiler, baseText, change.previousPath) : null;
    const headAnalysis = analyzable ? analyzeSource(compiler, headText, change.path) : null;
    const wasTestFile = isTestFile(change.previousPath);

    if (wasTestFile && (change.status === "D" || !isTestFile(change.path))) {
      if (!analyzable || baseAnalysis.counts.tests > 0) findings.push(removedTestFileFinding(change.previousPath, baseAnalysis ?? { counts: { tests: 0 } }));
      continue;
    }
    if (change.status === "D") continue;

    if (isTestFile(change.path) && analyzable) {
      testFilesAnalyzed += 1;
      findings.push(...compareTestAnalyses(change.path, baseAnalysis, headAnalysis));
    }
    const isConfigFile = matchesAny(change.path, settings.configFilePatterns);
    if (isConfigFile || isTestFile(change.path)) {
      findings.push(...compareNumericSettings(change.path, baseText, headText, { includeLowerIsWeaker: isConfigFile }));
    }
    if (isConfigFile) findings.push(...compareBypasses(change.path, baseText, headText));
    if (matchesAny(change.path, settings.baselinePaths) && change.path.endsWith(".json")) {
      findings.push(...compareBaseline(change.path, baseText, headText));
    }
    findings.push(...compareSuppressions(change.path, suppressionsIn(baseAnalysis, baseText, change.path), suppressionsIn(headAnalysis, headText, change.path)));
  }

  const headExceptions = readExceptions(readBlob(root, headSha, settings.exceptionsPath), settings.exceptionsPath);
  const baseExceptions = readExceptions(readBlob(root, evidence.mergeBaseSha, settings.exceptionsPath), settings.exceptionsPath);
  const resolved = applyExceptions(findings, headExceptions.exceptions, baseExceptions.exceptions);
  for (const problem of headExceptions.problems) {
    resolved.push({ rule: "exception-invalid", severity: "error", file: settings.exceptionsPath, message: `${problem}. An exception needs rule, file, reason and approvedBy.`, blocking: true });
  }

  const summary = {
    blocking: resolved.filter((finding) => finding.blocking).length,
    excepted: resolved.filter((finding) => finding.exception).length,
    warnings: resolved.filter((finding) => finding.severity === "warning").length,
  };
  return {
    schemaVersion: 1,
    tool: "test-integrity",
    status: summary.blocking > 0 ? "fail" : "pass",
    analysis: compiler ? "ast" : "text",
    baseSha,
    headSha,
    mergeBaseSha: evidence.mergeBaseSha,
    diffSha256: evidence.diffSha256,
    filesChanged: files.length,
    testFilesAnalyzed,
    summary,
    findings: resolved,
  };
}
