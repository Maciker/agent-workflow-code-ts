# HANDOFF — agent-workflow-code-ts (public)

Safe for a **public** repository. No private repo names, credentials, tokens,
personal contact data, or unpaid/proprietary course dumps.

Updated: 2026-12-27 · Branch context: `cursor/independent-review-gate-a443` (PR #16)

## Objective

Portable guardrails for agent-guided TypeScript development: canonical
instructions in `.ai/`, generated vendor adapters, deterministic quality gates,
cross-model QA contracts, and a fail-closed independent-review path for PRs.

## Current status

- Repository visibility: **public** (MIT).
- Open work: PR #16 — independent review gate, `test:integrity`, evidence bundle
  and portable review profile (draft until maintainer merge).
- Privacy scrub (this handoff): private training-source names removed from
  notices and intake docs; tree re-scanned for blocklisted private project names
  and secrets (see audit notes in the PR).

## Architecture

```text
.ai/                 canonical agents, commands, skills, MCP, policies
.agents/ .cursor/    generated vendor projections (do not edit by hand)
.codex/ .hermes/     generated vendor projections
.github/             Copilot adapter + CI workflow
tools/               deterministic gates (quality, qa, evidence, vendors, …)
src/ + test/         minimal example TypeScript package
quality/             baselines, schemas, review profile
docs/                operational documentation
```

Operating principle (from `AGENTS.md`): never treat an agent response as
accepted until checks have passed and a human has reviewed the relevant output.

## Installation

```bash
# Node 20+ (CI: 22 and 24), pnpm 10.17.1 (see packageManager field)
pnpm install --frozen-lockfile
pnpm setup:hooks        # optional local pre-commit / pre-push hooks
pnpm doctor
pnpm build
```

This package stays `"private": true` in `package.json` — it is a GitHub workflow
repository, not an npm publish target.

## Commands — run and test

```bash
pnpm quality:fast       # typecheck + lint + test
pnpm quality:full       # + arch + knip + jscpd + ratchet
pnpm quality:ci         # same gates CI uses
pnpm quality:stabilization  # ai:sync + vendors:check + codex:check + dogfood
pnpm test:integrity -- --base origin/main --head HEAD
pnpm prepr:gate         # exact-SHA independent review evidence before opening a PR
pnpm pr:review -- --input <post-pr-review-input.json> --report <post-pr-review-report.json>
```

CI (`.github/workflows/quality.yml`): `pnpm doctor`, `pnpm build`,
`pnpm quality:ci`, `pnpm quality:stabilization`, then fails on generated drift.

Equivalent with npm scripts (still invoke pnpm under the hood):

```bash
npm run quality:full
npm run test:integrity -- --base origin/main --head HEAD
```

## Environment variables (no secrets)

Copy `.env.example`. Never commit real keys. Placeholders only:

| Variable | Role |
| --- | --- |
| `AI_PROVIDER` / `AI_MODEL` / `AI_BASE_URL` / `AI_API_KEY` | Default tools/ai client |
| `AI_QA_PROVIDER` / `AI_QA_MODEL` / `AI_QA_BASE_URL` / `AI_QA_API_KEY` | Cross-model QA role (`pnpm qa:run`) |
| `AI_QA_STRUCTURED_OUTPUTS` | Optional JSON-schema support flag |
| `QA_REVIEWER_COMMAND` / `QA_REVIEWER_PROVIDER` / `QA_REVIEWER_MODEL` | Optional CLI reviewer (`pnpm qa:command-reviewer`) |
| `AI_MOCK_RESPONSE` | Offline mock provider payload |
| `REVIEW_PROFILE` | Optional path override for `quality/review-profile.json` |

`AI_PROVIDER`/`AI_MODEL` are **not** the implementer identity for gates — declare
implementer via `--implementer-provider` / `--implementer-model` on
`pnpm qa:prepare` or `pnpm qa:record`. Reviewer and implementer must be
different model families.

## Last stable commit

- `main`: `dc22a2c42c360b0c9bd3433b2e5c31798ee24ab3` —
  `docs: record 2026-10-13 public release review (#13)`
- PR #16 tip: `6db785be209c20a1af69ebd0a58d7400503ecdd7` (privacy scrub + this handoff)

Do not force-push or rewrite history on this public repository.

## Relevant decisions

1. `.ai/` is canonical; vendor trees are generated (`pnpm ai:sync`).
2. Discovery → plan → human approval → TDD → review → quality gates →
   cross-model QA → `prepr:gate` → PR → `pr:review`.
3. Independence is recomputed by **model family**; caller-supplied
   `independent`/`verified` flags alone are not trusted.
4. `test:integrity` blocks false-green patterns (skipped/focused tests, removed
   assertions, grown baselines, undocumented suppressions, check bypasses).
5. Third-party skill packs (Matt Pocock, Emil Kowalski) are MIT-attributed under
   `THIRD_PARTY_NOTICES.md` and `licenses/`; private training sources are
   summarized only and not named in the public tree.

## Known limitations

- No AI provider credentials in unattended CI: live `qa:run` / harness
  cross-model evidence needs a credentialed environment.
- Semgrep / Playwright / Stryker remain **opt-in** in `quality/review-profile.json`.
- `dogfood:check` is structural, not an end-to-end vendor runtime proof.
- Draft PR #16 does not by itself claim harness QA evidence; maintainer owns merge.

## How to resume in ~6 months

1. `git fetch origin && git checkout main && git pull`
2. Read `AGENTS.md`, `HANDOFF.md`, `docs/public-release.md`, `CHANGELOG.md`
3. `pnpm install --frozen-lockfile && pnpm quality:full && pnpm quality:stabilization`
4. If adapters drift: `pnpm ai:sync && pnpm vendors:check` (commit only intentional diffs)
5. Re-run a secret/privacy scan before any visibility or template change
6. Continue open Linear work under project **Agent Workflow Code TS** only via
   public issue IDs you already track externally — do not paste private portfolio
   details into this repo

## Continue with ChatGPT and Codex

**ChatGPT (or any chat model without a repo adapter)**

- Paste or attach `AGENTS.md` + this `HANDOFF.md` + the relevant
  `.ai/workspace/tasks/<task-id>/` artifacts.
- Ask for a plan first; require an Approval section before any production edits.
- Run gates locally yourself; do not accept “looks good” without command output.

**Codex**

```bash
pnpm ai:sync
pnpm quality:codex
# open the repo in Codex — it reads AGENTS.md, .codex/, and .agents/skills
```

Keep implementer and reviewer as different model families. Record evidence with
`pnpm qa:prepare` / `qa:record` or `qa:run`, then `pnpm prepr:gate` before a PR.

## Rules for future agents

- No force-push / history rewrite on public branches.
- No private repo names, client names, personal contact data, or real secrets.
- Do not grow quality baselines automatically.
- Prefer small vertical slices; commit on green; refactor separately.
