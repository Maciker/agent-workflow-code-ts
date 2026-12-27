# Test integrity guard

`pnpm test:integrity` compares the merge-base of the reviewed base and head and
fails when the change makes checks easier to pass without making the product
better.

## What it blocks

- Newly skipped, focused, conditional or expected-to-fail tests
- Deleted test cases or test files (renames that keep the cases are fine)
- Assertions removed from an existing test
- Lowered coverage / quality thresholds and raised timeouts
- Undocumented suppressions (`eslint-disable`, `@ts-ignore`, …)
- Grown quality baselines
- Check bypasses in CI or hooks (`continue-on-error`, `|| true`, `HUSKY=0`, …)

## Analysis mode

When the TypeScript compiler is installed the guard parses test files as ASTs so
text inside strings or comments is not mistaken for a test. Without it, a
conservative text scan is used. Force text mode with `TEST_INTEGRITY_ANALYSIS=text`.

## Exceptions

Record an approved exception in `quality/test-integrity-exceptions.json`:

```json
[
  {
    "rule": "tests-removed",
    "file": "test/legacy.test.ts",
    "reason": "Coverage moved to the money module",
    "approvedBy": "maintainer",
    "evidence": "docs/adr/0002.md"
  }
]
```

The gate reports the exception; it does not hide it.
