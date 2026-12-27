#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { absolutePath, qaRuntimeArgs, readJsonFile, sha256 } from "./qa-context.mjs";
import { loadReviewProfile } from "../review/profile.mjs";
import { explainIndependence } from "./model-identity.mjs";
import { buildRunManifest } from "./run-manifest.mjs";

const { root, argValue, contextPath, outputPath, manifestPath } = qaRuntimeArgs();

function fail(message) {
  throw new Error(message);
}

const context = readJsonFile(root, contextPath);
const { profile } = loadReviewProfile(root, argValue("--profile", context.profilePath ?? undefined));
const reviewerProvider = argValue("--reviewer-provider", null);
const reviewerModel = argValue("--reviewer-model", null);
const reviewerFamily = argValue("--reviewer-family", null);
const implementerProvider = argValue("--implementer-provider", context.implementerProvider ?? null);
const implementerModel = argValue("--implementer-model", context.implementerModel ?? null);
const implementerFamily = argValue("--implementer-family", context.implementerFamily ?? null);

const reviewAbsolute = absolutePath(root, outputPath);
if (!fs.existsSync(reviewAbsolute)) fail("Missing QA review at " + outputPath);

const manifest = buildRunManifest({
  context,
  contextPath,
  outputPath,
  reviewSha256: sha256(fs.readFileSync(reviewAbsolute, "utf8")),
  implementerProvider,
  implementerModel,
  implementerFamily,
  reviewerProvider,
  reviewerModel,
  reviewerFamily,
  identityPolicy: profile.identity,
  // Both identities were typed by a person or agent; nothing here proves which model ran.
  modelVerification: "declared",
});

const manifestAbsolute = absolutePath(root, manifestPath);
fs.mkdirSync(path.dirname(manifestAbsolute), { recursive: true });
fs.writeFileSync(manifestAbsolute, JSON.stringify(manifest, null, 2) + "\n");

console.log(JSON.stringify({
  recorded: true,
  reviewerIdentity: manifest.reviewerIdentity,
  implementerIdentity: manifest.implementerIdentity,
  modelVerification: manifest.modelVerification,
  independence: manifest.independence,
}, null, 2));

if (!manifest.independence.independent) {
  fail(`Reviewer is not independent from the implementer: ${explainIndependence(manifest.independence)}`);
}
