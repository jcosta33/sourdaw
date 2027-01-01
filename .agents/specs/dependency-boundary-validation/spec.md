---
type: spec
id: SPEC-dependency-boundary-validation
title: Dependency boundary validation
status: draft
owner: The Sourdaw team
sources:
    - research.md
    - ../../decisions/README.md
    - ../hardware-controller-ecosystem/spec.md
    - ../push-integration/spec.md
    - ../rave-timbre-transfer/spec.md
    - ../../../.dependency-cruiser.cjs
    - ../../../scripts/boundaries/dependency-cruiser.reachability.cjs
    - ../../../scripts/check-dependency-boundaries.mjs
    - ../../../.dependency-cruiser-known-violations-contract-reexports.json
    - ../../../.dependency-cruiser-warning-census.json
    - ../../../scripts/boundaries/dependency-cruiser.module-tiers.cjs
    - ../../../scripts/boundaries/dependency-cruiser.types.cjs
    - ../../../scripts/boundaries/dependency-cruiser.tests.cjs
    - ../../../scripts/boundaries/dependency-warning-census.mjs
    - ../../../package.json
    - ../../../tsconfig.json
---

# Dependency boundary validation

## Intent

Keep dependency validation honest as the project decides how to classify dormant
modules. This spec governs validator behavior and the no-orphans roadmap; current
checked-in authority and reproducible commands are recorded in [research.md](research.md),
without restating the project's architecture rules.

## Current state

`no-orphans` and `peer-deps-used` remain `warn`-severity signals, so warning rows
stay visible. `scripts/boundaries/dependency-warning-census.mjs` classifies each
main-cruise warning row from direct repository references with the precedence
runtime > generated > type-only > test-only > truly absent, recording sorted,
deduplicated, repo-relative evidence. The checked-in
`.dependency-cruiser-warning-census.json` is the current warning inventory and
exact baseline: `pnpm deps:validate` prints every current row with its
classification and evidence, and fails on novel, stale, or changed rows. The row
list and counts are not restated here; the census and its CI output are authoritative.

The five-path ownership and disposition map below records the pre-census inventory.
It is historical and pending wave 2 disposition, not the current warning inventory;
it assigns no owner or disposition to current census rows.

### Historical five-path ownership map (pre-census; pending wave 2)

| Warning path                                                 | Owning requirement and disposition                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/modules/MIDI/workers/controllerScriptingWorker.ts`      | [Hardware-controller-ecosystem AC-002](../hardware-controller-ecosystem/spec.md#ac-002--scripts-require-an-accepted-runtime-adr), [AC-004](../hardware-controller-ecosystem/spec.md#ac-004--script-grants-are-trusted-and-finite), [AC-005](../hardware-controller-ecosystem/spec.md#ac-005--script-effect-intents-have-exact-schemas), [AC-006](../hardware-controller-ecosystem/spec.md#ac-006--script-parameter-intents-use-command), [AC-007](../hardware-controller-ecosystem/spec.md#ac-007--script-midi-intents-use-one-bound-output), [AC-008](../hardware-controller-ecosystem/spec.md#ac-008--current-worker-warning-has-one-exact-disposition), [AC-009](../hardware-controller-ecosystem/spec.md#ac-009--script-source-loading-is-closed), [AC-010](../hardware-controller-ecosystem/spec.md#ac-010--script-results-use-one-closed-protocol), [AC-011](../hardware-controller-ecosystem/spec.md#ac-011--selected-runtime-confinement-is-observed), and [Push AC-028](../push-integration/spec.md#ac-028--separate-capability-secure-script-artifact): retain the warning until this exact file becomes the distinct script-bundle worker satisfying every linked requirement, or the same change satisfies the canonical accepted-ADR retirement condition in AC-008 below. Worker presence, a launcher, `new Function`, CSP alone, product reachability, a declarative-profile role, or an orphan exception does not close it. |
| `src/modules/AudioEngine/useCases/rave/encodeAudio.ts`       | [RAVE AC-024](../rave-timbre-transfer/spec.md#ac-024--direct-encode-helper-remains-test-only): retain as a direct deterministic helper until the exact-path relocation and direct-test gate is completed, or the same change satisfies AC-008 below. Product reachability and green helper tests do not close this warning.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `src/modules/AudioEngine/useCases/rave/decodeLatent.ts`      | [RAVE AC-032](../rave-timbre-transfer/spec.md#ac-032--direct-decode-helper-remains-test-only): retain as a direct deterministic helper until the exact-path relocation and direct-test gate is completed, or the same change satisfies AC-008 below. Product reachability and green helper tests do not close this warning.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `src/modules/AudioEngine/useCases/rave/timbreTransfer.ts`    | [RAVE AC-033](../rave-timbre-transfer/spec.md#ac-033--direct-timbre-helper-needs-behavioral-evidence): retain as a direct deterministic helper until the exact-path relocation and missing direct-behavior test gate is completed, or the same change satisfies AC-008 below. Product reachability and its current export-only test do not close this warning.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `src/modules/AudioEngine/useCases/rave/interpolateLatent.ts` | [RAVE AC-026](../rave-timbre-transfer/spec.md#ac-026--direct-pure-latent-interpolation-helper): retain as a direct deterministic helper until the exact-path relocation and missing endpoint/immutability test gate is completed, or the same change satisfies AC-008 below. Product reachability and its current partial test do not close this warning.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

For this historical map, each of the five warnings remained visible until its exact
path-specific disposition was met. Direct helper availability, passing checks, product
reachability, synthetic imports, and new registry entries did not clear the four RAVE
warnings. An ADR retirement was valid only under AC-008; the controller-worker warning
likewise required exact compliant activation or that same canonical retirement condition,
not Worker presence or wiring alone.

## Requirements

### AC-001 — Exact validator baselines

`pnpm deps:validate` MUST run the main, reachability, type, and test cruises with
fresh graphs and require zero error rows from those cruises and the worker-spawn
guard while keeping warning rows visible. The contract re-export ledger MUST be
required and compared exactly, and module tiers MUST match their manifest allowances.

Verify with: `pnpm deps:validate`

### AC-002 — No-orphans remains visible debt

The `no-orphans` rule MUST remain a warning until the real dormant-module cleanup
and product-owner decisions are complete; a passing baseline is not presented as
zero orphan debt while the warnings recorded in the checked-in census remain.

Verify with: `pnpm deps:validate`, `.dependency-cruiser-warning-census.json`, and the
`no-orphans` rule in `.dependency-cruiser.cjs`

### AC-003 — Type-aware orphan classification

Before narrowing orphan exclusions or promoting `no-orphans`, the project MUST
classify incoming runtime, type-only, and test-only references with a type-aware
analysis and triage its false positives instead of applying a blanket exclusion
change.

Verify with: a checked-in reproducible type-aware probe command and result recorded in
[research.md](research.md), plus `pnpm deps:validate`

### AC-004 — Evidence-based dynamic entrypoints

An intentional dynamic-entrypoint exception MUST be an exact file path backed by
direct launcher evidence such as `new Worker(new URL(..., import.meta.url))`; a
worker-shaped file without a launcher remains a visible warning.

Verify with: focused source-reference search and `pnpm deps:validate`

### AC-005 — Exact exceptions only

New intentional orphan exceptions MUST match one exact path and an evidenced
classification such as a dynamic entrypoint, shared test fixture, or runtime-used
type/helper; directory-wide orphan exceptions are prohibited. The existing
blanket shape exclusions are legacy classification debt documented in [research.md](research.md);
they are not broadened, and any narrowing is governed by AC-003.

Verify with: `.dependency-cruiser.cjs` review and `pnpm deps:validate`

### AC-006 — No fake reachability

No warning is cleared by a synthetic import, empty barrel export, artificial
registration, or other cosmetic wiring; product wiring or deletion MUST be
justified by its owning spec and verified by behavior coverage or AC-008's
accepted exact-path retirement condition.

Verify with: focused reference search, owning-spec review, and `pnpm deps:validate`

### AC-007 — Durable warning ownership

Each warning row in the checked-in census is the wave-2 ownership and disposition map
and MUST receive an exact owning requirement before source remediation; each row must
point to that requirement and, where applicable, AC-008's exact-path retirement condition.
The historical five-path map above and its linked hardware-controller, Push, and RAVE
requirements remain preserved as pending obligations, with any application to relocated
live paths pending wave-2 reconciliation.

Verify with: the checked-in census, the historical table and cross-links in this spec, the
linked hardware-controller, Push, and RAVE requirements, and `pnpm deps:validate`

### AC-008 — Accepted exact-path retirement

Any ADR-based retirement of a warning path in this map MUST be one atomic change that uses an
accepted ADR listed in `.agents/decisions/README.md`; names the exact path, its removal or relocation
disposition, its replacement or explicit no-replacement decision, the behavioral contract preserved
or ended, and direct evidence for that disposition; removes or relocates the exact path; updates its
owning cross-links and preservation tests; and records `pnpm deps:validate` evidence that the exact
warning is absent without a synthetic import or new orphan exception. A draft, unlisted,
prose-only, or future-intent ADR is not retirement authority.

Verify with: the accepted ADR and ledger entry, the same-change source/test/spec diff, focused
exact-path search, and `pnpm deps:validate`

### AC-009 — Static typecheck scope is explicit

The repository MUST describe the current static typecheck scope exactly, without
presenting app typechecking as evidence for excluded specs.

| Surface               | Current static coverage                                                                                    |
| --------------------- | ---------------------------------------------------------------------------------------------------------- |
| App source            | `pnpm typecheck` includes `src` and `vite-env.d.ts`, excluding `src/**/*.spec.ts` and `src/**/*.spec.tsx`. |
| Spec-inclusive source | `pnpm typecheck:test` includes `src` and `vite-env.d.ts`, including src specs.                             |

Verify with: compare the project inputs in `tsconfig.app.json` and `tsconfig.json`, and check both typecheck commands in CI.

## Open questions

- [x] Q-001 — Resolved for wave 1 by `scripts/boundaries/dependency-warning-census.mjs`
      and its checked-in census; current-row dispositions remain wave 2.

## Affected areas

- `.dependency-cruiser.cjs`, the four `pnpm deps:validate` cruise gates, and the warning census
- The checked-in warning census rows and their pending wave-2 dispositions
