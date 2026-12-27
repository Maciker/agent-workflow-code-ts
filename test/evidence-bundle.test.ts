import { afterEach, describe, expect, it } from "vitest";
import { createRepository, removeRepositories, type TempRepository } from "./support/temp-repository.js";
import { jsonOutput } from "./support/tool-runner.js";

afterEach(removeRepositories);

const CLI = "tools/evidence/evidence-bundle.mjs";
const BUNDLE = ".ai/workspace/evidence/bundle.json";

type Entry = {
  id: string;
  kind: string;
  status: string;
  source: string;
  exitCode: number | null;
  timedOut?: boolean;
  headSha: string;
  artifacts: Array<{ path: string; sha256: string }>;
  log?: { path: string };
  reason?: string;
};
type Verification = { status: string; headSha: string; reasons: string[]; entries: Entry[] };

const writeArtifact = (exitCode: number) =>
  `import { mkdirSync, writeFileSync } from "node:fs";\nmkdirSync(".quality", { recursive: true });\nwriteFileSync(".quality/unit.json", JSON.stringify({ failed: ${exitCode} }));\nconsole.log("token=" + (process.env.FAKE_API_TOKEN ?? "none"));\nprocess.exit(${exitCode});\n`;

function profile(checks: Array<Record<string, unknown>>) {
  return JSON.stringify({ schemaVersion: 1, name: "fixture", baseRef: "main", evidence: { requiredForPrePr: true, checks } });
}

const unitCheck = { id: "unit-tests", kind: "unit-tests", tool: "fixture", command: "node scripts/unit.mjs", artifacts: [".quality/unit.json"] };
const browserCheck = { id: "browser", kind: "browser", command: "node scripts/missing.mjs", when: { paths: ["web/**"] } };

function repositoryWith(checks: Array<Record<string, unknown>>, unitExitCode = 0): TempRepository {
  const repository = createRepository({
    "quality/review-profile.json": profile(checks),
    "scripts/unit.mjs": writeArtifact(unitExitCode),
    "src/feature.ts": "export const answer = 1;\n",
  });
  repository.git("checkout", "-q", "-b", "feature");
  repository.commit("change", { "src/feature.ts": "export const answer = 2;\n" });
  return repository;
}

const verify = (repository: TempRepository) => {
  const result = repository.tool(CLI, ["verify"]);
  return { status: result.status, verification: jsonOutput<Verification>(result) };
};

describe("evidence bundle", () => {
  it("records executed checks with hashed artifacts and accepts them for the same head", () => {
    const repository = repositoryWith([unitCheck, browserCheck]);

    const collected = repository.tool(CLI, ["collect"]);
    const { status, verification } = verify(repository);

    expect(collected.status).toBe(0);
    expect(status).toBe(0);
    expect(verification.status).toBe("sufficient");
    expect(verification.headSha).toBe(repository.head());
    const [unit, browser] = verification.entries;
    expect(unit).toMatchObject({ id: "unit-tests", status: "pass", source: "executed", exitCode: 0, headSha: repository.head() });
    expect(unit?.artifacts[0]?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(browser).toMatchObject({ id: "browser", status: "not-applicable" });
    expect(browser?.reason).toContain("web/**");
  });

  it("runs a path-scoped check when a matching file changed", () => {
    const repository = repositoryWith([unitCheck, browserCheck]);
    repository.commit("ui change", { "web/page.html": "<main></main>\n" });

    const collected = repository.tool(CLI, ["collect"]);

    expect(collected.status).not.toBe(0);
    expect(verify(repository).verification.reasons).toEqual(["required_evidence_failed:browser"]);
  });

  it("is insufficient when a required check fails, even though the tool exits after recording it", () => {
    const repository = repositoryWith([unitCheck], 1);

    const collected = repository.tool(CLI, ["collect"]);
    const { status, verification } = verify(repository);

    expect(collected.status).not.toBe(0);
    expect(status).not.toBe(0);
    expect(verification.status).toBe("insufficient");
    expect(verification.reasons).toEqual(["required_evidence_failed:unit-tests"]);
  });

  it("does not block on an optional check that fails", () => {
    const repository = repositoryWith([{ ...unitCheck, required: false }], 1);

    repository.tool(CLI, ["collect"]);

    expect(verify(repository).verification.status).toBe("sufficient");
  });

  it("rejects evidence recorded for another head", () => {
    const repository = repositoryWith([unitCheck]);
    repository.tool(CLI, ["collect"]);
    repository.commit("late change", { "src/feature.ts": "export const answer = 3;\n" });

    const { status, verification } = verify(repository);

    expect(status).not.toBe(0);
    expect(verification.reasons).toEqual(["evidence_stale:unit-tests"]);
  });

  it("rejects an artifact that changed after it was recorded", () => {
    const repository = repositoryWith([unitCheck]);
    repository.tool(CLI, ["collect"]);
    repository.write({ ".quality/unit.json": "{\"failed\":0,\"edited\":true}" });

    expect(verify(repository).verification.reasons).toEqual(["evidence_artifact_changed:unit-tests:.quality/unit.json"]);
  });

  it("is insufficient when required evidence was never collected", () => {
    const repository = repositoryWith([unitCheck]);

    const { status, verification } = verify(repository);

    expect(status).not.toBe(0);
    expect(verification.reasons).toEqual(["required_evidence_missing:unit-tests"]);
  });

  it("treats a timeout as missing evidence", () => {
    const slow = { id: "slow", kind: "e2e-tests", command: "node -e \"setTimeout(() => {}, 30000)\"", timeoutSeconds: 1 };
    const repository = repositoryWith([slow]);

    repository.tool(CLI, ["collect"]);
    const { verification } = verify(repository);

    expect(verification.entries[0]).toMatchObject({ status: "error", timedOut: true });
    expect(verification.reasons).toEqual(["required_evidence_incomplete:slow"]);
  });

  it("does not count evidence produced from uncommitted changes", () => {
    const repository = repositoryWith([unitCheck]);
    repository.write({ "src/feature.ts": "export const answer = 99;\n" });

    repository.tool(CLI, ["collect"]);

    expect(verify(repository).verification.reasons).toContain("evidence_from_dirty_worktree:unit-tests");
  });

  it("accepts declared external evidence only with a passing status and marks it as declared", () => {
    const security = { id: "security", kind: "security", command: "semgrep scan --json" };
    const repository = repositoryWith([security]);
    repository.write({ ".quality/semgrep.json": "{\"results\":[]}" });
    const declare = (status: string) =>
      repository.tool(CLI, ["add", "--id", "security", "--kind", "security", "--status", status, "--command", "semgrep scan --json", "--artifact", ".quality/semgrep.json"]);

    declare("partial");
    const partial = verify(repository).verification;
    declare("pass");
    const passed = verify(repository).verification;

    expect(partial.reasons).toEqual(["required_evidence_incomplete:security"]);
    expect(passed.status).toBe("sufficient");
    expect(passed.entries[0]).toMatchObject({ status: "pass", source: "declared" });
  });

  it("keeps secret values from the environment out of the recorded log", () => {
    const repository = repositoryWith([unitCheck]);

    repository.tool(CLI, ["collect"], { FAKE_API_TOKEN: "not-a-real-token-1234567890" });
    const entry = repository.readJson<{ entries: Entry[] }>(BUNDLE).entries[0];
    const log = repository.read(entry?.log?.path ?? "");

    expect(log).toContain("token=[REDACTED:FAKE_API_TOKEN]");
    expect(log).not.toContain("not-a-real-token-1234567890");
  });

  it("records an ad-hoc command with its observed exit code", () => {
    const repository = repositoryWith([]);

    const result = repository.tool(CLI, ["run", "--id", "smoke", "--kind", "other", "--", "node", "-e", "process.exit(3)"]);
    const entry = repository.readJson<{ entries: Entry[] }>(BUNDLE).entries[0];

    expect(result.status).not.toBe(0);
    expect(entry).toMatchObject({ id: "smoke", status: "fail", exitCode: 3, source: "executed" });
  });

  it("fails closed on a profile with an unknown setting", () => {
    const repository = createRepository({ "quality/review-profile.json": JSON.stringify({ schemaVersion: 1, evidense: {} }) });

    const result = repository.tool(CLI, ["verify"]);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("evidense is not a known setting");
  });
});
