---
name: testing-file-layout
description: >-
    Place Vitest specs and helpers in their canonical folders under their
    canonical names, import through the right paths, and choose the mock seam
    (DI injection or `vi.mock`). ALWAYS apply when creating, moving, or renaming
    a `*.spec.ts` / `*.spec.tsx` file or shared test helper, changing its import
    boundaries or mock seams, or reviewing a diff that adds or relocates tests.
    Skip test behavior and evidence (test-design), production code, test runner
    configuration, and docs.
---

## Purpose

Specs live in `__tests__/` directories, never beside the source. Co-located specs, barrels inside `__tests__/`, and shared helpers dumped next to one-off tests make suites hard to find and move. E2E and browser automation are a different harness.

## Rules

### 1. Specs live in `__tests__/` inside the owning folder

For a single `path/to/SourceFile.ts` subject, default to `path/to/__tests__/SourceFile.spec.ts` — same basename, `.spec.tsx` for components. A behavior spanning several subjects may have a behavior-named integration spec in the owning folder's `__tests__/`.

**Why:** specs next to their concept folder stay discoverable and move with refactors; co-location beside the source fights the project convention.

### 2. Reproduce before you fix

Follow the red-before-fix procedure in the test-design skill (rule 7) for behavior changes and bug fixes.

### 3. Import the subject one level up

From the `addTrack` spec in a use-case `__tests__` folder, import `../addTrack`. For a multi-subject spec, import local subjects relatively and foreign modules through contract barrels — not private models or deep use-case files. Test seams may double external systems while retaining real collaborators needed for the asserted behavior.

**Why:** a foreign deep import is the same architecture violation in a test that it is in production code.

**Enforced by:** the test-inclusive dependency-cruiser rules: `cross-module-index-only` and `no-relative-cross-module-imports` for specs inside the modules tree; `external-tests-contract-only` and `external-tests-no-relative-module-imports` for specs outside the modules tree under the source tree (note: `external-tests-no-relative-module-imports` applies only to source-tree external tests, because the end-to-end tests use relative module-source imports in `typeof import()` expressions and in their persisted-hydration entry helper); `repo-tests-contract-only` (plus `export-ogg-codecs-oracle-only`) for static imports in the repository test folder; `scripts-tests-contract-only` (plus `desktop-latency-readings-wire-parity-only`) for all edge types including `dynamic-import` and `type-import` under the scripts tests; and the e2e runtime module import spec under the scripts tests for runtime module-source loads, relative/alias dynamic imports, and `import(...)` type-import expressions anywhere in the repository test folder.

### 4. Put shared helpers in their canonical folder

Module-wide dummies, fixtures, and module-local mocks that are not a single-spec detail live in the module-root `__tests__` folder of their module and are imported relatively from deeper specs. Test utilities shared across modules (a mock `AudioContext`, shared helpers) live in the shared helpers' `__tests__` folder. DI and event runtime test helpers live in the testing folders of infra's DI and events areas. Never scatter one-off copies. No barrel inside a `__tests__` folder.

**Why:** barrels and misplaced helpers become a second private API nobody owns.

### 5. Pick the mock seam by how the dependency is wired

- An injectable (a function wrapped in `inject()`): double its dependencies with `spy<T>()` and `injectDependencies()` from the infra DI testing helpers.
- A module outside the inject map (for example the desktop bridge utility), or a thin static same-module repository an injectable uses that is not in the inject map: `vi.mock` that module.
- Never mix `vi.mock` and `injectDependencies()` for the same dependency; pick one.
- Mocking another module's contract barrel (`useCases`, `stores`, `events`, presentation `views`) is sanctioned in two shapes only: a factory naming every export the spec's module graph imports from that barrel, or a factory that spreads `await importOriginal()` first and overrides only the stubs. The spread is faithful by default but loads the real module graph, so measure it on a heavy barrel. A hand-listed factory that misses a name goes stale the moment the barrel grows: the missing export resolves to `undefined` and can redden every test in the file.

**Why:** the DI seam is the one the code actually exposes, so a hoisted `vi.mock` over an injectable hides it and makes the spec order-dependent; a stale barrel factory breaks specs in modules the author never touched.

**Enforced by:** `pnpm test:barrel-mocks` (Nightly) for contract-barrel factory coverage and `injectDependencies()` for missing declared DI mocks; does not enforce choosing `injectDependencies` over `vi.mock`.

### 6. Hard gate: the targeted spec passes in CI

PR CI's bounded affected-unit job runs the changed product spec and its failure fails `Gate`. Read
the job log to observe the assertion it executed.

**Why:** an unexecuted test is not a test.

**Enforced by:** the Vitest zero-test guard fails a run that collects no case or executes no assertion.

## References

- Test-inclusive dependency-cruiser barrel rules, ratcheted by the dependency boundary check.
