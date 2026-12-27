# Portable review profile

`quality/review-profile.json` is the opt-in configuration shared by `prepr:gate`,
`pr:review`, `test:integrity` and the evidence bundle. Consumer repositories can copy or extend this file without forking the gate scripts.

## Sections

| Section | Purpose |
| --- | --- |
| `identity` | Independence basis (`family` or `model`), harness requirement, forbidden reviewer providers, extra family prefixes. |
| `testIntegrity` | Anti-false-green guard scope and the exceptions file. |
| `evidence` | Checks that attach hashed artifacts to the review bundle. |

## Identity policy

Independence is computed from provider/model names. By default two models of the
same family (for example two Claude or two GPT lines) are not independent, and
the same model reached through another provider is not independent either. The
offline `mock` provider never counts as a reviewer.

## Evidence checks

Each check has an id, kind, command and optional path filter. `pnpm evidence:collect`
runs the applicable checks for `HEAD` and records exit codes, redacted logs and
artifact digests. A required check that is missing, stale, failed, timed out or
produced from an uncommitted worktree makes the bundle insufficient.

Optional kinds for consumer repos: `security` (Semgrep), `mutation` (StrykerJS),
`browser` / `accessibility` (Playwright). They stay opt-in here; adopting them is
a per-repository decision with measured cost.

## Exceptions

`quality/test-integrity-exceptions.json` lists documented weakenings. Each entry
needs `rule`, `file`, `reason` and `approvedBy`. An exception is reported
explicitly; it is never a silent pass.
