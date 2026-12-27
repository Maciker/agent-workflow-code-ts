import { afterEach, describe, expect, it } from "vitest";
import path from "node:path";
import { removeRepositories } from "./support/temp-repository.js";
import { IMPLEMENTER, REVIEWER, passingReview, reviewedRepository } from "./support/reviewed-repository.js";
import { jsonOutput } from "./support/tool-runner.js";

afterEach(removeRepositories);

function reviewerCommand(repository: ReturnType<typeof reviewedRepository>, review = passingReview()) {
  const relativePath = ".ai/workspace/qa/outputs/command-review.json";
  repository.write({ [relativePath]: JSON.stringify(review) });
  return `node -e "process.stdout.write(require('node:fs').readFileSync(process.argv[1], 'utf8'))" ${relativePath}`;
}

describe("command reviewer adapter", () => {
  it("records a successful CLI review with declared identities and refuses the same family", () => {
    const repository = reviewedRepository();
    const command = reviewerCommand(repository);

    const ok = repository.tool("tools/qa/run-command-reviewer.mjs", [
      "--command", command,
      "--reviewer-provider", REVIEWER.provider, "--reviewer-model", REVIEWER.model,
      "--implementer-provider", IMPLEMENTER.provider, "--implementer-model", IMPLEMENTER.model,
    ]);
    const sameFamily = repository.tool("tools/qa/run-command-reviewer.mjs", [
      "--command", command,
      "--reviewer-provider", "anthropic", "--reviewer-model", "claude-opus-x",
      "--implementer-provider", IMPLEMENTER.provider, "--implementer-model", IMPLEMENTER.model,
    ]);

    expect(ok.status).toBe(0);
    expect(jsonOutput(ok).modelVerification).toBe("declared");
    expect(sameFamily.status).not.toBe(0);
    expect(sameFamily.stderr).toContain("not independent");
  });

  it("fails closed on invalid JSON and on a non-zero command", () => {
    const repository = reviewedRepository();

    const invalid = repository.tool("tools/qa/run-command-reviewer.mjs", [
      "--command", "node -e \"process.stdout.write('not-json')\"",
      "--reviewer-provider", REVIEWER.provider, "--reviewer-model", REVIEWER.model,
      "--implementer-provider", IMPLEMENTER.provider, "--implementer-model", IMPLEMENTER.model,
    ]);
    const failed = repository.tool("tools/qa/run-command-reviewer.mjs", [
      "--command", "node -e \"process.exit(2)\"",
      "--reviewer-provider", REVIEWER.provider, "--reviewer-model", REVIEWER.model,
      "--implementer-provider", IMPLEMENTER.provider, "--implementer-model", IMPLEMENTER.model,
    ]);

    expect(invalid.status).not.toBe(0);
    expect(invalid.stderr).toContain("valid JSON");
    expect(failed.status).not.toBe(0);
    expect(failed.stderr).toContain("exited 2");
  });

  it("marks harness evidence only when a provider-reported model is supplied", () => {
    const repository = reviewedRepository();
    const command = reviewerCommand(repository);

    const result = repository.tool("tools/qa/run-command-reviewer.mjs", [
      "--command", command,
      "--reviewer-provider", REVIEWER.provider, "--reviewer-model", REVIEWER.model,
      "--reported-model", REVIEWER.model,
      "--implementer-provider", IMPLEMENTER.provider, "--implementer-model", IMPLEMENTER.model,
    ]);

    expect(result.status).toBe(0);
    expect(jsonOutput(result).modelVerification).toBe("harness");
    expect(path.basename(repository.readJson<{ outputPath: string }>(".ai/workspace/qa/outputs/qa-run.json").outputPath ?? "qa-review.json")).toBe("qa-review.json");
  });
});
