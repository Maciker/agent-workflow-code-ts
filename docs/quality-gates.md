# Quality gates

Quality gates are split into three levels.

## `quality:fast`

Fast local feedback:

```bash
pnpm quality:fast
```

Runs:

```text
typecheck -> lint -> unit tests
```

Use this after small edits and before commits.

## `quality:full`

Deterministic integration feedback:

```bash
pnpm quality:full
```

Runs:

```text
quality:fast -> architecture -> dead code -> duplication -> ratchet
```

Use this before push and in CI.

## `quality:agent`

Agent-generated change validation:

```bash
pnpm quality:agent
```

Runs:

```text
quality:full -> prepr:gate
```

This requires a real cross-model QA review at:

```text
.ai/workspace/qa/outputs/qa-review.json
```

Prepare and record the exact-SHA review before running the strict gate:

```bash
pnpm qa:prepare -- --base origin/main --head HEAD --implementer-provider <provider> --implementer-model <model>
pnpm qa:record -- --reviewer-provider <provider> --reviewer-model <model>
pnpm prepr:gate
```

`pnpm qa:gate` validates the review JSON. `pnpm prepr:gate` additionally checks:

- exact base/head/merge-base SHAs and the diff digest
- working-tree and QA-input integrity
- reviewer independence by model family (not just string inequality)
- test integrity (no silent weakened tests)
- optional evidence-bundle sufficiency when the review profile requires it

It writes `.ai/workspace/qa/outputs/review-provenance.json` and `.md`, and exits
non-zero with `BLOCKED` when independence or SHA evidence cannot be proven.
Identities recorded with `qa:record` are declared; `pnpm qa:run` or
`pnpm qa:command-reviewer -- --reported-model …` can record harness evidence.

## Post-PR review

After a PR is created:

```bash
pnpm pr:evidence -- --pr <n> --url <pr-url>
pnpm pr:review -- --input <post-pr-review-input.json> --report <post-pr-review-report.json>
```

It returns exactly one of `APPROVED`, `CHANGES_REQUESTED`, `PENDING` or `BLOCKED`.
`BLOCKED` and `CHANGES_REQUESTED` exit non-zero. The input must contain the exact
PR base/head SHA, a complete diff digest, required checks, comments, existing
reviews, implementer/reviewer identities with evidence, and durable publication
evidence. See `docs/post-pr-review.md`.

## Portable profile

`quality/review-profile.json` configures identity policy, test integrity and
evidence checks for this repository and for consumers. See `docs/review-profile.md`.

## Rule

Deterministic checks are hard gates. LLM review is a semantic gate. Do not use one as a replacement for the other.
