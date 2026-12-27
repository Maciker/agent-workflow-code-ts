import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Portable review profile: one JSON file per repository that tells the review gates which
 * identity policy, test-integrity scope and evidence checks apply. Every gate reads the same
 * file, so a consumer repository changes its profile, never the tooling.
 */
export const DEFAULT_PROFILE_PATH = "quality/review-profile.json";

export const EVIDENCE_KINDS = Object.freeze([
  "static-analysis",
  "unit-tests",
  "integration-tests",
  "e2e-tests",
  "security",
  "browser",
  "accessibility",
  "mutation",
  "architecture",
  "ratchet",
  "build",
  "other",
]);

export const DEFAULT_PROFILE = Object.freeze({
  schemaVersion: 1,
  name: "default",
  baseRef: "origin/main",
  identity: Object.freeze({
    independence: "family",
    requireHarnessReviewer: false,
    forbiddenReviewerProviders: Object.freeze(["mock"]),
    families: Object.freeze({}),
  }),
  testIntegrity: Object.freeze({
    enabled: true,
    testFilePatterns: Object.freeze([
      "**/*.test.*",
      "**/*.spec.*",
      "**/*.e2e.*",
      "**/__tests__/**",
      "**/test/**",
      "**/tests/**",
      "**/e2e/**",
    ]),
    configFilePatterns: Object.freeze([
      "package.json",
      "**/vitest.config.*",
      "**/vitest.workspace.*",
      "**/vite.config.*",
      "**/jest.config.*",
      "**/playwright.config.*",
      "**/stryker.conf.*",
      "**/stryker.config.*",
      "**/.nycrc*",
      "**/.c8rc*",
      "**/jscpd.config.json",
      "**/codecov.yml",
      "quality/quality.yml",
      "quality/review-profile.json",
      ".github/workflows/**",
      ".githooks/**",
      ".husky/**",
      "azure/pipelines/**",
    ]),
    baselinePaths: Object.freeze(["quality/baselines/**"]),
    exceptionsPath: "quality/test-integrity-exceptions.json",
  }),
  evidence: Object.freeze({
    bundlePath: ".ai/workspace/evidence/bundle.json",
    requiredForPrePr: false,
    requiredForPostPr: false,
    checks: Object.freeze([]),
  }),
});

export function sha256Hex(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

const GLOB_SPECIALS = /[.+^${}()|[\]\\]/g;

/** Minimal glob support: `**` crosses directories, `*` and `?` stay inside one path segment. */
export function globToRegExp(pattern) {
  let source = "";
  const text = String(pattern).replaceAll("\\", "/");
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === "*" && text[index + 1] === "*") {
      const followedBySlash = text[index + 2] === "/";
      source += followedBySlash ? "(?:.*/)?" : ".*";
      index += followedBySlash ? 2 : 1;
    } else if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(GLOB_SPECIALS, "\\$&");
    }
  }
  return new RegExp(`^${source}$`);
}

export function matchesAny(filePath, patterns) {
  const normalized = String(filePath).replaceAll("\\", "/");
  return (patterns ?? []).some((pattern) => globToRegExp(pattern).test(normalized));
}

const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isNonEmptyString = (value) => typeof value === "string" && value.trim() !== "";
const isStringList = (value) => Array.isArray(value) && value.every(isNonEmptyString);

const SECTION_RULES = {
  identity: {
    independence: (value) => ["family", "model"].includes(value) || "must be \"family\" or \"model\"",
    requireHarnessReviewer: (value) => typeof value === "boolean" || "must be a boolean",
    forbiddenReviewerProviders: (value) => isStringList(value) || "must be a list of provider names",
    families: (value) =>
      (isPlainObject(value) && Object.values(value).every(isStringList)) || "must map a family name to a list of model-name prefixes",
  },
  testIntegrity: {
    enabled: (value) => typeof value === "boolean" || "must be a boolean",
    testFilePatterns: (value) => isStringList(value) || "must be a list of glob patterns",
    configFilePatterns: (value) => isStringList(value) || "must be a list of glob patterns",
    baselinePaths: (value) => isStringList(value) || "must be a list of glob patterns",
    exceptionsPath: (value) => isNonEmptyString(value) || "must be a path",
  },
  evidence: {
    bundlePath: (value) => isNonEmptyString(value) || "must be a path",
    requiredForPrePr: (value) => typeof value === "boolean" || "must be a boolean",
    requiredForPostPr: (value) => typeof value === "boolean" || "must be a boolean",
    checks: (value) => Array.isArray(value) || "must be a list of checks",
  },
};

const CHECK_RULES = {
  id: (value) => (isNonEmptyString(value) && /^[a-z0-9][a-z0-9._-]*$/.test(value)) || "must be a lowercase identifier",
  kind: (value) => EVIDENCE_KINDS.includes(value) || `must be one of: ${EVIDENCE_KINDS.join(", ")}`,
  tool: (value) => isNonEmptyString(value) || "must be a tool name",
  command: (value) => isNonEmptyString(value) || "must be a shell command",
  required: (value) => typeof value === "boolean" || "must be a boolean",
  artifacts: (value) => isStringList(value) || "must be a list of paths",
  timeoutSeconds: (value) => (Number.isInteger(value) && value > 0) || "must be a positive integer",
  when: (value) => (isPlainObject(value) && isStringList(value.paths) && Object.keys(value).length === 1) || "must be { \"paths\": [globs] }",
};

function applyRules(target, rules, label, errors) {
  for (const [key, value] of Object.entries(target)) {
    const rule = rules[key];
    if (!rule) {
      errors.push(`${label}.${key} is not a known setting`);
      continue;
    }
    const outcome = rule(value);
    if (outcome !== true) errors.push(`${label}.${key} ${outcome}`);
  }
}

/** Returns a list of problems; an unknown key is a problem, so a typo cannot silently disable a check. */
export function validateProfile(raw) {
  if (!isPlainObject(raw)) return ["profile must be a JSON object"];
  const errors = [];
  if (raw.schemaVersion !== 1) errors.push("schemaVersion must be 1");
  for (const key of ["name", "baseRef"]) {
    if (raw[key] !== undefined && !isNonEmptyString(raw[key])) errors.push(`${key} must be a non-empty string`);
  }
  for (const key of Object.keys(raw)) {
    if (!["$schema", "schemaVersion", "name", "baseRef", ...Object.keys(SECTION_RULES)].includes(key)) {
      errors.push(`${key} is not a known setting`);
    }
  }
  for (const [section, rules] of Object.entries(SECTION_RULES)) {
    if (raw[section] === undefined) continue;
    if (!isPlainObject(raw[section])) {
      errors.push(`${section} must be an object`);
      continue;
    }
    applyRules(raw[section], rules, section, errors);
  }

  const checks = Array.isArray(raw.evidence?.checks) ? raw.evidence.checks : [];
  const seen = new Set();
  checks.forEach((check, index) => {
    const label = `evidence.checks[${index}]`;
    if (!isPlainObject(check)) {
      errors.push(`${label} must be an object`);
      return;
    }
    applyRules(check, CHECK_RULES, label, errors);
    for (const key of ["id", "kind", "command"]) {
      if (check[key] === undefined) errors.push(`${label}.${key} is required`);
    }
    if (seen.has(check.id)) errors.push(`${label}.id "${check.id}" is duplicated`);
    seen.add(check.id);
  });
  return errors;
}

function mergeProfile(raw) {
  const merged = { ...DEFAULT_PROFILE, ...raw };
  for (const section of Object.keys(SECTION_RULES)) {
    merged[section] = { ...DEFAULT_PROFILE[section], ...(raw[section] ?? {}) };
  }
  merged.evidence.checks = merged.evidence.checks.map((check) => ({ required: true, artifacts: [], ...check }));
  delete merged.$schema;
  return merged;
}

/**
 * Resolution order: explicit path, `REVIEW_PROFILE`, `quality/review-profile.json`, built-in defaults.
 * A path that was asked for and is missing, or a profile that does not validate, is an error.
 */
export function loadReviewProfile(root, explicitPath) {
  const requested = explicitPath ?? process.env.REVIEW_PROFILE ?? null;
  const relativePath = requested ?? DEFAULT_PROFILE_PATH;
  const absolutePath = path.isAbsolute(relativePath) ? relativePath : path.join(root, relativePath);
  if (!fs.existsSync(absolutePath)) {
    if (requested) throw new Error(`Review profile not found: ${relativePath}`);
    return { profile: mergeProfile({}), path: null, sha256: null, source: "defaults" };
  }
  const text = fs.readFileSync(absolutePath, "utf8");
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error(`Review profile ${relativePath} is not valid JSON: ${error.message}`);
  }
  const errors = validateProfile(raw);
  if (errors.length > 0) throw new Error(`Review profile ${relativePath} is invalid: ${errors.join("; ")}`);
  return { profile: mergeProfile(raw), path: relativePath, sha256: sha256Hex(text), source: "file" };
}
