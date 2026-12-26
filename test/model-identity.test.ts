import { describe, expect, it } from "vitest";
import { jsonOutput, runTool } from "./support/tool-runner.js";

type Assessment = {
  independent: boolean;
  basis: string;
  reasons: string[];
  implementer: { identity: string | null; family: string | null; familySource: string | null };
  reviewer: { identity: string | null; family: string | null; familySource: string | null };
};

function assess(implementer: [string, string], reviewer: [string, string], extra: string[] = []) {
  const result = runTool("tools/qa/model-identity.mjs", [
    "--implementer-provider", implementer[0], "--implementer-model", implementer[1],
    "--reviewer-provider", reviewer[0], "--reviewer-model", reviewer[1],
    ...extra,
  ]);
  return { status: result.status, assessment: jsonOutput<Assessment>(result) };
}

describe("model independence", () => {
  it("accepts a reviewer from a different model family", () => {
    const { status, assessment } = assess(["cursor", "claude-fable-5-2"], ["openai-compat", "qwen2.5-coder-32b-instruct"]);

    expect(status).toBe(0);
    expect(assessment.independent).toBe(true);
    expect(assessment.implementer.family).toBe("claude");
    expect(assessment.reviewer.family).toBe("qwen");
    expect(assessment.reviewer.familySource).toBe("derived");
  });

  it("rejects the same provider and model", () => {
    const { status, assessment } = assess(["openai", "gpt-x"], ["OpenAI", "GPT-X"]);

    expect(status).not.toBe(0);
    expect(assessment.independent).toBe(false);
    expect(assessment.reasons).toContain("same_provider_and_model");
  });

  it("rejects the same model reached through another provider or route", () => {
    const { status, assessment } = assess(["anthropic", "claude-sonnet-x"], ["openrouter", "anthropic/claude-sonnet-x"]);

    expect(status).not.toBe(0);
    expect(assessment.reasons).toContain("same_model_via_different_provider");
  });

  it("rejects two different models of one family", () => {
    const { status, assessment } = assess(["openai", "gpt-x"], ["azure", "o3-mini"]);

    expect(status).not.toBe(0);
    expect(assessment.reasons).toEqual(["same_model_family"]);
  });

  it("accepts two models of one family only when the policy asks for model-level independence", () => {
    const { status, assessment } = assess(["openai", "gpt-x"], ["openai", "gpt-y"], ["--independence", "model"]);

    expect(status).toBe(0);
    expect(assessment.basis).toBe("model");
  });

  it("fails closed when a model family cannot be derived", () => {
    const { status, assessment } = assess(["local", "7b-instruct"], ["openai", "gpt-x"]);

    expect(status).not.toBe(0);
    expect(assessment.reasons).toContain("model_family_unknown");
  });

  it("uses a declared family when the model name does not reveal it", () => {
    const { status, assessment } = assess(["local", "7b-instruct"], ["openai", "gpt-x"], ["--implementer-family", "mistral"]);

    expect(status).toBe(0);
    expect(assessment.implementer.familySource).toBe("declared");
  });

  it("never treats the offline mock provider as an independent reviewer", () => {
    const { status, assessment } = assess(["openai", "gpt-x"], ["mock", "qwen-coder"]);

    expect(status).not.toBe(0);
    expect(assessment.reasons).toContain("reviewer_provider_not_independent");
  });

  it("fails closed when an identity is incomplete", () => {
    const result = runTool("tools/qa/model-identity.mjs", ["--implementer-provider", "openai", "--reviewer-provider", "qwen", "--reviewer-model", "qwen-coder"]);

    expect(result.status).not.toBe(0);
    expect(jsonOutput<Assessment>(result).reasons).toContain("implementer_identity_missing");
  });
});
