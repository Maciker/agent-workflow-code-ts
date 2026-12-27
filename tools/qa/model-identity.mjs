#!/usr/bin/env node
import { argHelpers, isMainModule } from "../lib/args.mjs";
import { loadReviewProfile } from "../review/profile.mjs";

/**
 * Model families known by their public naming. The table maps a model-name prefix to the line
 * of models it belongs to, so that two models of one vendor line are not counted as independent.
 * It is a naming heuristic, not proof of lineage: extend it with `identity.families` in the
 * review profile, or declare the family explicitly when a name does not reveal it.
 */
const KNOWN_FAMILIES = Object.freeze({
  claude: ["claude"],
  gpt: ["gpt", "chatgpt", "o1", "o3", "o4", "codex", "davinci"],
  gemini: ["gemini", "gemma", "palm"],
  grok: ["grok"],
  qwen: ["qwen", "qwq"],
  llama: ["llama", "meta-llama", "codellama"],
  mistral: ["mistral", "mixtral", "codestral", "devstral", "magistral", "ministral", "pixtral"],
  deepseek: ["deepseek"],
  kimi: ["kimi", "moonshot"],
  glm: ["glm", "chatglm"],
  minimax: ["minimax", "abab"],
  command: ["command", "cohere"],
  nova: ["nova", "titan"],
  phi: ["phi"],
  composer: ["composer"],
});

const clean = (value) => String(value ?? "").trim().toLowerCase();

/** The model name without a gateway route: `openrouter/vendor/model-x` and `vendor/model-x` are both `model-x`. */
export function modelKey(model) {
  const segments = clean(model).split("/").filter(Boolean);
  return segments.at(-1) ?? "";
}

function matchFamilyTable(name, table) {
  let best = null;
  for (const [family, prefixes] of Object.entries(table ?? {})) {
    for (const prefix of prefixes) {
      const candidate = clean(prefix);
      if (!candidate || !name.startsWith(candidate)) continue;
      // A prefix must not stop in the middle of a word: `phi` does not claim `phind-x`.
      const next = name[candidate.length];
      if (next !== undefined && /[a-z]/.test(next)) continue;
      if (!best || candidate.length > best.length) best = { family: clean(family), length: candidate.length };
    }
  }
  return best?.family ?? null;
}

/** Derives the family from the model name: profile table, then the built-in table, then the leading word. */
export function deriveFamily(model, extraFamilies = {}) {
  const name = modelKey(model).split(":")[0];
  if (!name) return null;
  const fromTable = matchFamilyTable(name, extraFamilies) ?? matchFamilyTable(name, KNOWN_FAMILIES);
  if (fromTable) return fromTable;
  const leadingWord = name.match(/^[a-z]{2,}/);
  return leadingWord ? leadingWord[0] : null;
}

/**
 * Normalizes one party. `identity` is null unless both provider and model are present.
 * `familySource` tells whether the family was typed by the operator or derived from the name.
 */
export function describeParty(party = {}, extraFamilies = {}) {
  const provider = clean(party.provider);
  const model = clean(party.model);
  const declaredFamily = clean(party.family);
  const family = declaredFamily || deriveFamily(model, extraFamilies);
  return {
    provider: provider || null,
    model: model || null,
    identity: provider && model ? `${provider}:${model}` : null,
    modelKey: modelKey(model) || null,
    family: family || null,
    familySource: !family ? null : declaredFamily ? "declared" : "derived",
  };
}

/**
 * Decides whether the reviewer is independent from the implementer. Nothing here trusts a
 * caller-supplied "independent" flag: the result is computed from the two identities.
 */
export function assessIndependence(implementerInput, reviewerInput, policy = {}) {
  const basis = policy.independence === "model" ? "model" : "family";
  const forbidden = (policy.forbiddenReviewerProviders ?? ["mock"]).map(clean);
  const implementer = describeParty(implementerInput, policy.families);
  const reviewer = describeParty(reviewerInput, policy.families);
  const reasons = [];

  if (!implementer.identity) reasons.push("implementer_identity_missing");
  if (!reviewer.identity) reasons.push("reviewer_identity_missing");
  if (reviewer.provider && forbidden.includes(reviewer.provider)) reasons.push("reviewer_provider_not_independent");

  if (implementer.identity && reviewer.identity) {
    if (implementer.identity === reviewer.identity) {
      reasons.push("same_provider_and_model");
    } else if (implementer.modelKey === reviewer.modelKey) {
      reasons.push("same_model_via_different_provider");
    } else if (basis === "family") {
      if (!implementer.family || !reviewer.family) reasons.push("model_family_unknown");
      else if (implementer.family === reviewer.family) reasons.push("same_model_family");
    }
  }

  return {
    independent: reasons.length === 0,
    basis,
    reasons,
    familyDistinct: Boolean(implementer.family && reviewer.family && implementer.family !== reviewer.family),
    implementer,
    reviewer,
  };
}

const REASON_TEXT = Object.freeze({
  implementer_identity_missing: "the implementer provider and model are required",
  reviewer_identity_missing: "the reviewer provider and model are required",
  reviewer_provider_not_independent: "this reviewer provider never counts as an independent reviewer",
  same_provider_and_model: "reviewer and implementer are the same model",
  same_model_via_different_provider: "reviewer and implementer are the same model reached through different providers",
  same_model_family: "reviewer and implementer belong to the same model family",
  model_family_unknown: "a model family could not be derived; declare it with --implementer-family / --reviewer-family",
});

export function explainIndependence(assessment) {
  return assessment.reasons.map((reason) => REASON_TEXT[reason] ?? reason).join("; ");
}

if (isMainModule(import.meta.url)) {
  const { value } = argHelpers();
  let policy;
  try {
    policy = { ...loadReviewProfile(process.cwd(), value("--profile", undefined)).profile.identity };
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
  const independence = value("--independence", undefined);
  if (independence) policy.independence = independence;
  const party = (role) => ({
    provider: value(`--${role}-provider`, null),
    model: value(`--${role}-model`, null),
    family: value(`--${role}-family`, null),
  });
  const assessment = assessIndependence(party("implementer"), party("reviewer"), policy);
  console.log(JSON.stringify(assessment, null, 2));
  if (!assessment.independent) {
    console.error(`Not independent: ${explainIndependence(assessment)}`);
    process.exit(1);
  }
}
