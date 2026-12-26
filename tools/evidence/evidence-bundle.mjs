#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { absolutePath, diffEvidence, resolveRefSha, runGit } from "../qa/qa-context.mjs";
import { EVIDENCE_KINDS, loadReviewProfile, matchesAny } from "../review/profile.mjs";
import { ENTRY_STATUSES, fileEvidence, readBundle, upsertEntry, verifyBundle, writeBundle } from "./bundle.mjs";

const USAGE = `Usage: node tools/evidence/evidence-bundle.mjs <command> [options]

Commands:
  collect [--base <ref>] [--only <id,id>]      Run the profile checks for HEAD and record them
  run --id <id> --kind <kind> -- <command...>  Run one command and record it
  add --id <id> --kind <kind> --status <s> --command <text> [--artifact <path>]...
                                               Attach a result produced elsewhere (recorded as declared)
  verify [--report <path>]                     Decide whether the bundle is sufficient for HEAD

Common options: --profile <path>, --tool <name>, --artifact <path> (repeatable), --timeout <seconds>`;

const DEFAULT_TIMEOUT_SECONDS = 1800;
const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)/i;

const root = process.cwd();
const [command, ...rest] = process.argv.slice(2);
const separator = rest.indexOf("--");
const options = separator === -1 ? rest : rest.slice(0, separator);
const trailing = separator === -1 ? [] : rest.slice(separator + 1);

const option = (name, fallback) => {
  const index = options.indexOf(name);
  return index >= 0 && options[index + 1] !== undefined ? options[index + 1] : fallback;
};
const optionList = (name) => options.flatMap((token, index) => (token === name && options[index + 1] !== undefined ? [options[index + 1]] : []));

function fail(message) {
  console.error(message);
  process.exit(1);
}

/** Replaces the value of every secret-looking environment variable so that a log can be shared. */
function redactSecrets(text) {
  let redacted = text;
  for (const [name, value] of Object.entries(process.env)) {
    if (!SECRET_NAME.test(name) || !value || value.length < 8) continue;
    redacted = redacted.split(value).join(`[REDACTED:${name}]`);
  }
  return redacted;
}

function killProcessTree(child) {
  try {
    if (process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

/** Runs a command with its output in `logPath` and reports what was observed; it never throws. */
function execute({ shellCommand, argv, timeoutSeconds, logPath }) {
  return new Promise((resolve) => {
    const startedAt = new Date();
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const log = fs.openSync(logPath, "w");
    const spawnOptions = { cwd: root, stdio: ["ignore", log, log], detached: process.platform !== "win32" };
    const child = shellCommand ? spawn(shellCommand, { ...spawnOptions, shell: true }) : spawn(argv[0], argv.slice(1), spawnOptions);
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
    }, timeoutSeconds * 1000);

    const finish = (observed) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fs.closeSync(log);
      fs.writeFileSync(logPath, redactSecrets(fs.readFileSync(logPath, "utf8")));
      resolve({ startedAt: startedAt.toISOString(), durationMs: Date.now() - startedAt.getTime(), timedOut, ...observed });
    };
    child.on("error", (error) => finish({ exitCode: null, signal: null, spawnError: error.message }));
    child.on("close", (exitCode, signal) => finish({ exitCode, signal, spawnError: null }));
  });
}

const workingTreeIsClean = () => runGit(root, ["status", "--porcelain"]).trim() === "";

function observedStatus(outcome) {
  if (outcome.timedOut || outcome.spawnError || outcome.exitCode === null) return "error";
  return outcome.exitCode === 0 ? "pass" : "fail";
}

async function recordExecution({ profile, headSha, check, shellCommand, argv }) {
  const logRelative = path.posix.join(path.posix.dirname(profile.evidence.bundlePath.replaceAll("\\", "/")), "logs", `${check.id}.log`);
  const cleanBefore = workingTreeIsClean();
  const outcome = await execute({ shellCommand, argv, timeoutSeconds: check.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS, logPath: absolutePath(root, logRelative) });
  const entry = {
    id: check.id,
    kind: check.kind,
    tool: check.tool ?? null,
    command: shellCommand ?? argv.join(" "),
    source: "executed",
    status: observedStatus(outcome),
    exitCode: outcome.exitCode,
    signal: outcome.signal,
    timedOut: outcome.timedOut,
    ...(outcome.spawnError ? { reason: `The command could not be started: ${outcome.spawnError}` } : {}),
    ...(outcome.timedOut ? { reason: `The command exceeded ${check.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS} seconds and was stopped` } : {}),
    startedAt: outcome.startedAt,
    durationMs: outcome.durationMs,
    headSha,
    workingTreeClean: cleanBefore && workingTreeIsClean(),
    log: fileEvidence(root, logRelative),
    artifacts: (check.artifacts ?? []).map((artifact) => fileEvidence(root, artifact)),
  };
  writeBundle(root, profile.evidence.bundlePath, upsertEntry(readBundle(root, profile.evidence.bundlePath), entry, headSha));
  return entry;
}

function changedPathsSince(baseRef, headSha) {
  try {
    return diffEvidence(root, resolveRefSha(root, baseRef), headSha).files.map((file) => file.path);
  } catch {
    // Without a resolvable base every path-scoped check runs: running too much is the safe side.
    return null;
  }
}

function describe(entry) {
  const seconds = entry.durationMs === undefined ? "" : ` (${(entry.durationMs / 1000).toFixed(1)}s)`;
  return `evidence ${entry.id} [${entry.kind}]: ${entry.status}${seconds}${entry.reason ? ` - ${entry.reason}` : ""}`;
}

async function collect(profile, headSha) {
  const only = option("--only", "").split(",").filter(Boolean);
  const checks = profile.evidence.checks.filter((check) => only.length === 0 || only.includes(check.id));
  if (checks.length === 0) console.log("No evidence checks are configured in the review profile.");
  if (!workingTreeIsClean()) console.error("The working tree has uncommitted changes: evidence recorded now will not count for HEAD.");

  const changedPaths = changedPathsSince(option("--base", profile.baseRef), headSha);
  let blocked = false;
  for (const check of checks) {
    const scoped = check.when?.paths;
    if (scoped && changedPaths && !changedPaths.some((file) => matchesAny(file, scoped))) {
      const entry = {
        id: check.id, kind: check.kind, tool: check.tool ?? null, command: check.command, source: "executed",
        status: "not-applicable", exitCode: null, headSha, workingTreeClean: null, artifacts: [],
        reason: `No changed file matches ${scoped.join(", ")}`,
      };
      writeBundle(root, profile.evidence.bundlePath, upsertEntry(readBundle(root, profile.evidence.bundlePath), entry, headSha));
      console.log(describe(entry));
      continue;
    }
    console.log(`evidence ${check.id} [${check.kind}]: running ${check.command}`);
    const entry = await recordExecution({ profile, headSha, check, shellCommand: check.command });
    console.log(describe(entry));
    if (entry.status !== "pass") {
      console.error(`--- last lines of ${entry.log.path}`);
      console.error(fs.readFileSync(absolutePath(root, entry.log.path), "utf8").trimEnd().split("\n").slice(-25).join("\n"));
      if (check.required) blocked = true;
    }
  }
  if (blocked) fail("Required evidence is missing or failing; the bundle is insufficient.");
}

function requireKind(kind) {
  if (!EVIDENCE_KINDS.includes(kind)) fail(`--kind must be one of: ${EVIDENCE_KINDS.join(", ")}`);
  return kind;
}

function checkFromOptions() {
  const id = option("--id");
  if (!id) fail("--id is required");
  const timeout = option("--timeout");
  return {
    id,
    kind: requireKind(option("--kind")),
    tool: option("--tool", null),
    artifacts: optionList("--artifact"),
    ...(timeout ? { timeoutSeconds: Number(timeout) } : {}),
  };
}

async function runOne(profile, headSha) {
  if (trailing.length === 0) fail("run needs a command after `--`");
  const entry = await recordExecution({ profile, headSha, check: checkFromOptions(), argv: trailing });
  console.log(describe(entry));
  if (entry.status !== "pass") process.exit(1);
}

function addDeclared(profile, headSha) {
  const check = checkFromOptions();
  const status = option("--status");
  if (!ENTRY_STATUSES.includes(status)) fail(`--status must be one of: ${ENTRY_STATUSES.join(", ")}`);
  const producedBy = option("--command");
  if (!producedBy) fail("--command is required: state the command that produced this result");
  const entry = {
    id: check.id, kind: check.kind, tool: check.tool, command: producedBy, source: "declared", status,
    exitCode: null, headSha, workingTreeClean: null, recordedAt: new Date().toISOString(),
    ...(option("--summary") ? { summary: option("--summary") } : {}),
    artifacts: check.artifacts.map((artifact) => fileEvidence(root, artifact)),
  };
  writeBundle(root, profile.evidence.bundlePath, upsertEntry(readBundle(root, profile.evidence.bundlePath), entry, headSha));
  console.log(describe(entry));
}

function verify(profile, headSha) {
  const verification = verifyBundle({ root, profile, headSha });
  const reportPath = option("--report");
  if (reportPath) {
    fs.mkdirSync(path.dirname(absolutePath(root, reportPath)), { recursive: true });
    fs.writeFileSync(absolutePath(root, reportPath), `${JSON.stringify(verification, null, 2)}\n`);
  }
  console.log(JSON.stringify(verification, null, 2));
  if (verification.status !== "sufficient") fail(`Evidence bundle is insufficient: ${verification.reasons.join(", ")}`);
}

try {
  if (!["collect", "run", "add", "verify"].includes(command)) {
    console.log(USAGE);
    process.exit(command === undefined || command === "help" ? 0 : 1);
  }
  const { profile } = loadReviewProfile(root, option("--profile", undefined));
  const headSha = resolveRefSha(root, "HEAD");
  if (command === "collect") await collect(profile, headSha);
  else if (command === "run") await runOne(profile, headSha);
  else if (command === "add") addDeclared(profile, headSha);
  else verify(profile, headSha);
} catch (error) {
  fail(`Evidence bundle failed: ${error.message}`);
}
