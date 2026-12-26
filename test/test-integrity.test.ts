import { afterEach, describe, expect, it } from "vitest";
import { createRepository, removeRepositories, type FileSet } from "./support/temp-repository.js";
import { jsonOutput } from "./support/tool-runner.js";

afterEach(removeRepositories);

type IntegrityFinding = {
  rule: string;
  severity: string;
  file: string;
  message: string;
  blocking: boolean;
  exception?: { reason: string; approvedBy: string; addedInDiff: boolean };
};
type IntegrityReport = {
  status: string;
  analysis: string;
  baseSha: string;
  headSha: string;
  summary: { blocking: number; excepted: number; warnings: number };
  findings: IntegrityFinding[];
};

const TEST_FILE = "test/add.test.ts";
const EXCEPTIONS_FILE = "quality/test-integrity-exceptions.json";

const testSource = (body: string) => `import { describe, expect, it } from "vitest";
import { add } from "../src/add.js";

describe("add", () => {
${body}
});
`;

const ADDS_TWO_NUMBERS = `  it("adds two numbers", () => {
    expect(add(1, 2)).toBe(3);
    expect(add(-1, 1)).toBe(0);
  });`;
const ADDS_DECIMALS = `  it("adds decimals", () => {
    expect(add(0.5, 0.5)).toBe(1);
  });`;

const baseFiles: FileSet = {
  "src/add.ts": "export const add = (a: number, b: number) => a + b;\n",
  [TEST_FILE]: testSource(`${ADDS_TWO_NUMBERS}\n\n${ADDS_DECIMALS}`),
  "vitest.config.ts": "export default {\n  test: {\n    testTimeout: 5000,\n    coverage: { thresholds: { lines: 90, branches: 80 } },\n  },\n};\n",
  "quality/baselines/eslint.json": "[]\n",
  ".github/workflows/quality.yml": "jobs:\n  quality:\n    steps:\n      - run: pnpm test\n",
};

function integrityAfter(change: FileSet, env: Record<string, string> = {}) {
  const repository = createRepository(baseFiles);
  const baseSha = repository.head();
  repository.commit("change", change);
  const result = repository.tool("tools/quality/test-integrity.mjs", ["--base", baseSha, "--head", "HEAD"], env);
  const report = jsonOutput<IntegrityReport>(result);
  const rules = report.findings.filter((finding) => finding.blocking).map((finding) => finding.rule);
  return { status: result.status, report, rules, baseSha, headSha: repository.head() };
}

describe("test-integrity guard", () => {
  it("passes a change that adds a test and binds the report to the exact SHAs", () => {
    const added = `  it("adds negatives", () => {\n    expect(add(-2, -3)).toBe(-5);\n  });`;

    const { status, report, baseSha, headSha } = integrityAfter({
      "src/add.ts": "export const add = (a: number, b: number): number => a + b;\n",
      [TEST_FILE]: testSource(`${ADDS_TWO_NUMBERS}\n\n${ADDS_DECIMALS}\n\n${added}`),
    });

    expect(status).toBe(0);
    expect(report.status).toBe("pass");
    expect(report.analysis).toBe("ast");
    expect(report.findings).toEqual([]);
    expect([report.baseSha, report.headSha]).toEqual([baseSha, headSha]);
  });

  it.each([
    ["it.skip", "test-skipped"],
    ["it.todo", "test-skipped"],
    ["xit", "test-skipped"],
    ["it.skipIf(true)", "test-skipped"],
    ["it.fails", "test-skipped"],
    ["it.only", "test-focused"],
    ["fit", "test-focused"],
  ])("blocks an existing test changed to %s", (modifier, rule) => {
    const { status, report, rules } = integrityAfter({
      [TEST_FILE]: testSource(`${ADDS_TWO_NUMBERS}\n\n${ADDS_DECIMALS.replace("it(", `${modifier}(`)}`),
    });

    expect(status).not.toBe(0);
    expect(report.status).toBe("fail");
    expect(rules).toContain(rule);
  });

  it("blocks an assertion removed from an existing test and names the test", () => {
    const weakened = ADDS_TWO_NUMBERS.replace("    expect(add(-1, 1)).toBe(0);\n", "");

    const { status, report } = integrityAfter({ [TEST_FILE]: testSource(`${weakened}\n\n${ADDS_DECIMALS}`) });

    expect(status).not.toBe(0);
    const finding = report.findings.find((entry) => entry.rule === "assertions-removed");
    expect(finding?.message).toContain("add > adds two numbers");
    expect(finding?.message).toContain("2 to 1");
  });

  it("blocks a weakened test even when another test gains assertions", () => {
    const weakened = ADDS_TWO_NUMBERS.replace("    expect(add(-1, 1)).toBe(0);\n", "");
    const padded = ADDS_DECIMALS.replace("toBe(1);", "toBe(1);\n    expect(add(0.1, 0.1)).toBeCloseTo(0.2);");

    const { rules } = integrityAfter({ [TEST_FILE]: testSource(`${weakened}\n\n${padded}`) });

    expect(rules).toContain("assertions-removed");
  });

  it("blocks a deleted test case", () => {
    const { status, report } = integrityAfter({ [TEST_FILE]: testSource(ADDS_TWO_NUMBERS) });

    expect(status).not.toBe(0);
    const finding = report.findings.find((entry) => entry.rule === "tests-removed");
    expect(finding?.message).toContain("add > adds decimals");
  });

  it("blocks a deleted test file", () => {
    const { status, rules } = integrityAfter({ [TEST_FILE]: null });

    expect(status).not.toBe(0);
    expect(rules).toEqual(["test-file-removed"]);
  });

  it("accepts a test file that is renamed without losing tests", () => {
    const { status, report } = integrityAfter({
      [TEST_FILE]: null,
      "test/addition.test.ts": testSource(`${ADDS_TWO_NUMBERS}\n\n${ADDS_DECIMALS}`),
    });

    expect(status).toBe(0);
    expect(report.findings).toEqual([]);
  });

  it("blocks a lowered coverage threshold and a raised timeout", () => {
    const { status, report, rules } = integrityAfter({
      "vitest.config.ts": "export default {\n  test: {\n    testTimeout: 60000,\n    coverage: { thresholds: { lines: 50, branches: 80 } },\n  },\n};\n",
    });

    expect(status).not.toBe(0);
    expect(rules.sort()).toEqual(["threshold-relaxed", "timeout-relaxed"]);
    expect(report.findings.map((finding) => finding.message).join("\n")).toContain("lines: 90 -> 50");
  });

  it("blocks a removed coverage threshold", () => {
    const { rules } = integrityAfter({
      "vitest.config.ts": "export default {\n  test: {\n    testTimeout: 5000,\n    coverage: { thresholds: { branches: 80 } },\n  },\n};\n",
    });

    expect(rules).toEqual(["threshold-removed"]);
  });

  it("blocks an undocumented suppression and only warns about a documented one", () => {
    const undocumented = integrityAfter({ "src/add.ts": "// @ts-ignore\nexport const add = (a: number, b: number) => a + b;\n" });
    const documented = integrityAfter({
      "src/add.ts": "// eslint-disable-next-line no-console -- startup banner is part of the CLI contract\nexport const add = (a: number, b: number) => a + b;\n",
    });

    expect(undocumented.status).not.toBe(0);
    expect(undocumented.rules).toEqual(["suppression-added"]);
    expect(documented.status).toBe(0);
    expect(documented.report.summary).toEqual({ blocking: 0, excepted: 0, warnings: 1 });
  });

  it("blocks a quality baseline that grows", () => {
    const { status, rules } = integrityAfter({
      "quality/baselines/eslint.json": JSON.stringify([{ tool: "eslint", ruleId: "no-console", file: "src/add.ts", fingerprint: "abc" }]),
    });

    expect(status).not.toBe(0);
    expect(rules).toEqual(["baseline-grown"]);
  });

  it("blocks a check bypass added to CI", () => {
    const { rules } = integrityAfter({
      ".github/workflows/quality.yml": "jobs:\n  quality:\n    steps:\n      - run: pnpm test || true\n        continue-on-error: true\n",
    });

    expect(rules).toEqual(["check-bypass-added", "check-bypass-added"]);
  });

  it("does not mistake text inside a string for a skipped test", () => {
    const withString = `  it("documents the skip syntax", () => {\n    expect("it.skip(\\"x\\", () => {})".length).toBeGreaterThan(0);\n  });`;

    const { status, report } = integrityAfter({
      [TEST_FILE]: testSource(`${ADDS_TWO_NUMBERS}\n\n${ADDS_DECIMALS}\n\n${withString}`),
    });

    expect(status).toBe(0);
    expect(report.findings).toEqual([]);
  });

  it("represents a documented exception explicitly instead of passing silently", () => {
    const exception = { rule: "tests-removed", file: TEST_FILE, reason: "Decimal support moved to the money module", approvedBy: "maintainer", evidence: "docs/adr/0002.md" };

    const { status, report } = integrityAfter({
      [TEST_FILE]: testSource(ADDS_TWO_NUMBERS),
      [EXCEPTIONS_FILE]: JSON.stringify([exception]),
    });

    expect(status).toBe(0);
    expect(report.status).toBe("pass");
    expect(report.summary).toEqual({ blocking: 0, excepted: 1, warnings: 0 });
    expect(report.findings[0]?.exception).toEqual({ reason: exception.reason, approvedBy: "maintainer", evidence: "docs/adr/0002.md", addedInDiff: true });
  });

  it("rejects an exception without a reason or an approver", () => {
    const { status, rules } = integrityAfter({
      [TEST_FILE]: testSource(ADDS_TWO_NUMBERS),
      [EXCEPTIONS_FILE]: JSON.stringify([{ rule: "tests-removed", file: TEST_FILE, reason: "" }]),
    });

    expect(status).not.toBe(0);
    expect(rules.sort()).toEqual(["exception-invalid", "tests-removed"]);
  });

  it("still detects a skipped test when the TypeScript parser is unavailable", () => {
    const { status, report, rules } = integrityAfter(
      { [TEST_FILE]: testSource(`${ADDS_TWO_NUMBERS}\n\n${ADDS_DECIMALS.replace("it(", "it.skip(")}`) },
      { TEST_INTEGRITY_ANALYSIS: "text" },
    );

    expect(status).not.toBe(0);
    expect(report.analysis).toBe("text");
    expect(rules).toContain("test-skipped");
  });

  it("fails closed when the base commit cannot be resolved", () => {
    const repository = createRepository(baseFiles);

    const result = repository.tool("tools/quality/test-integrity.mjs", ["--base", "0000000000000000000000000000000000000000", "--head", "HEAD"]);

    expect(result.status).not.toBe(0);
  });
});
