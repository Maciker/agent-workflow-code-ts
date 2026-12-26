import fs from "node:fs";
import path from "node:path";
import { sha256Hex } from "../review/profile.mjs";

/**
 * Evidence bundle: one manifest that lists every check run for a head commit (tests, security
 * scans, browser and accessibility runs, static analysis) with its command, observed exit code
 * and hashed artifacts. The gates read the bundle; they never take a check result on trust.
 *
 * `source: "executed"` means this tool ran the command and observed the exit code.
 * `source: "declared"` means an operator attached a result produced elsewhere.
 */
export const ENTRY_STATUSES = Object.freeze(["pass", "fail", "error", "partial", "skipped", "not-applicable"]);
const SATISFYING_STATUSES = new Set(["pass", "not-applicable"]);

const absolute = (root, relativePath) => (path.isAbsolute(relativePath) ? relativePath : path.join(root, relativePath));

export function readBundle(root, bundlePath) {
  const file = absolute(root, bundlePath);
  if (!fs.existsSync(file)) return null;
  const bundle = JSON.parse(fs.readFileSync(file, "utf8"));
  if (bundle?.schemaVersion !== 1 || !Array.isArray(bundle.entries)) throw new Error(`Unsupported evidence bundle at ${bundlePath}`);
  return bundle;
}

export function writeBundle(root, bundlePath, bundle) {
  const file = absolute(root, bundlePath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(bundle, null, 2)}\n`);
}

/** Size and digest of a file, or `{ missing: true }` when it does not exist. */
export function fileEvidence(root, relativePath) {
  const file = absolute(root, relativePath);
  const normalized = String(relativePath).replaceAll("\\", "/");
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return { path: normalized, missing: true };
  const content = fs.readFileSync(file);
  return { path: normalized, sha256: sha256Hex(content), bytes: content.length };
}

/** Adds or replaces an entry. Entries recorded for another head are dropped: they prove nothing about this one. */
export function upsertEntry(bundle, entry, headSha) {
  const current = bundle && bundle.headSha === headSha ? bundle : { schemaVersion: 1, headSha, entries: [] };
  return {
    ...current,
    updatedAt: new Date().toISOString(),
    entries: [...current.entries.filter((existing) => existing.id !== entry.id), entry],
  };
}

function entryProblems(root, entry, headSha) {
  if (entry.headSha !== headSha) return [`evidence_stale:${entry.id}`];
  const problems = [];
  if (entry.status === "fail") problems.push(`required_evidence_failed:${entry.id}`);
  else if (!SATISFYING_STATUSES.has(entry.status)) problems.push(`required_evidence_incomplete:${entry.id}`);
  if (entry.workingTreeClean === false) problems.push(`evidence_from_dirty_worktree:${entry.id}`);

  for (const recorded of [...(entry.artifacts ?? []), ...(entry.log ? [entry.log] : [])]) {
    const now = fileEvidence(root, recorded.path);
    if (recorded.missing || now.missing) problems.push(`evidence_artifact_missing:${entry.id}:${recorded.path}`);
    else if (now.sha256 !== recorded.sha256) problems.push(`evidence_artifact_changed:${entry.id}:${recorded.path}`);
  }
  return problems;
}

/**
 * Decides whether the bundle is sufficient for `headSha` under the profile. A required check
 * that is missing, stale, failed, incomplete or whose artifacts changed makes it insufficient.
 * Checks outside the profile and optional checks are reported with their problems but do not block.
 */
export function verifyBundle({ root, profile, headSha }) {
  const bundle = readBundle(root, profile.evidence.bundlePath);
  const recorded = new Map((bundle?.entries ?? []).map((entry) => [entry.id, entry]));
  const reasons = [];
  const entries = [];

  for (const check of profile.evidence.checks) {
    const entry = recorded.get(check.id);
    recorded.delete(check.id);
    if (!entry) {
      if (check.required) reasons.push(`required_evidence_missing:${check.id}`);
      entries.push({ id: check.id, kind: check.kind, command: check.command, status: "missing", required: check.required, problems: [] });
      continue;
    }
    const problems = entryProblems(root, entry, headSha);
    if (check.required) reasons.push(...problems);
    entries.push({ ...entry, required: check.required, problems });
  }
  for (const entry of recorded.values()) {
    entries.push({ ...entry, required: false, problems: entryProblems(root, entry, headSha) });
  }

  return {
    schemaVersion: 1,
    status: reasons.length === 0 ? "sufficient" : "insufficient",
    headSha,
    bundlePath: profile.evidence.bundlePath,
    reasons,
    entries,
  };
}
