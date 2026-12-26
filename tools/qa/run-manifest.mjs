import { assessIndependence, describeParty } from "./model-identity.mjs";

/**
 * Builds the QA run manifest. Independence is always recomputed from the identities; callers
 * never supply a trusted `independent` flag. `modelVerification` is `failed` when independence
 * cannot be demonstrated, even if the identities were typed.
 */
export function buildRunManifest({
  context,
  contextPath,
  outputPath,
  reviewSha256,
  implementerProvider,
  implementerModel,
  implementerFamily = null,
  reviewerProvider,
  reviewerModel,
  reviewerFamily = null,
  identityPolicy = {},
  modelVerification,
}) {
  const independence = assessIndependence(
    { provider: implementerProvider, model: implementerModel, family: implementerFamily },
    { provider: reviewerProvider, model: reviewerModel, family: reviewerFamily },
    identityPolicy,
  );
  const implementer = independence.implementer;
  const reviewer = independence.reviewer;
  const evidence = independence.independent ? modelVerification : "failed";

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    contextPath,
    inputPath: context.inputPath,
    inputSha256: context.inputSha256,
    baseSha: context.baseSha,
    headSha: context.headSha,
    mergeBaseSha: context.mergeBaseSha,
    diffSha256: context.diffSha256,
    diffAlgorithm: context.diffAlgorithm,
    outputPath,
    reviewSha256,
    reviewerProvider: reviewer.provider,
    reviewerModel: reviewer.model,
    // Only an explicitly declared family is stored; derived families are recomputed at gate time.
    reviewerFamily: reviewer.familySource === "declared" ? reviewer.family : null,
    implementerProvider: implementer.provider,
    implementerModel: implementer.model,
    implementerFamily: implementer.familySource === "declared" ? implementer.family : null,
    reviewerIdentity: reviewer.identity,
    implementerIdentity: implementer.identity,
    modelDistinct: Boolean(implementer.identity && reviewer.identity && implementer.identity !== reviewer.identity),
    independence,
    // harness: reviewer identity came from the provider call; declared: typed by a person/agent.
    modelVerification: evidence,
  };
}

export function partyFromContext(context, role) {
  return describeParty({
    provider: context?.[`${role}Provider`],
    model: context?.[`${role}Model`],
    family: context?.[`${role}Family`],
  });
}
