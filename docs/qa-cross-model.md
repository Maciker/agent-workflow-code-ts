# Cross-model QA gate

The QA gate is the non-deterministic layer of the workflow. It does not replace typecheck, lint, tests, architecture checks or the ratchet.

Its job is to catch semantic problems that deterministic tools usually miss:

- wrong behavior even when tests pass
- missing edge cases
- weak or misleading tests
- unnecessary complexity
- architecture drift
- regression risk
- security or validation gaps

## Policy

The model that reviews the change must be an independent model family from the
implementer (configured in `quality/review-profile.json`). The same model through
another provider, or two models of one family, fails closed.

The QA agent is read-only. It reviews the clean input and returns JSON. It does not patch code.

```text
score >= 80 + pass + no blockers       -> continue
score 60-79 or iterate                 -> executor fixes and repeats
score < 60 or stop                     -> human decision required
```

## Local workflow

Generate the QA input and exact-SHA context:

```bash
pnpm qa:prepare -- --base origin/main --head HEAD --implementer-provider <provider> --implementer-model <model>
```

The command writes `.ai/workspace/qa/inputs/qa-context.json`, including the resolved base/head SHAs and a working-tree snapshot. Any change after review invalidates the report.

Send this file to a different model:

```text
.ai/workspace/qa/inputs/qa-input.md
```

Save the model response as JSON:

```text
.ai/workspace/qa/outputs/qa-review.json
```

When the model returns Markdown with a fenced JSON block, extract it:

```bash
pnpm qa:extract -- raw-qa-output.md --out .ai/workspace/qa/outputs/qa-review.json
```

Validate the schema:

```bash
pnpm qa:validate
```

Run the gate:

```bash
pnpm qa:gate
```

Record both identities (they are declared, not machine-verified; `pnpm qa:run`
writes this record itself), or run a CLI reviewer:

```bash
pnpm qa:record -- --reviewer-provider <provider> --reviewer-model <model>
# or
pnpm qa:command-reviewer -- --command '<opencode|other cli>' \
  --reviewer-provider <provider> --reviewer-model <model> \
  --implementer-provider <provider> --implementer-model <model>
pnpm quality:agent
```

Never invent provider or model names. If the independent reviewer is unavailable,
stop and report the blocker.

## Expected JSON

```json
{
  "score": 85,
  "decision": "pass",
  "summary": "The change matches the plan and tests cover the main behavior.",
  "blocking_findings": [],
  "missing_tests": [],
  "non_blocking_findings": [],
  "confidence": "high"
}
```

## Failure modes

`iterate` means the executor may continue, but only to address the listed findings.

`stop` means the agent must stop. A human must clarify intent, reduce scope or return to discovery.

A missing QA review fails `pnpm qa:gate` by default. Use `pnpm qa:gate -- --optional` only in CI jobs where QA is deliberately disabled.
