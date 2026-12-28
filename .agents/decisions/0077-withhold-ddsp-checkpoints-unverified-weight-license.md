---
type: adr
id: 0077
title: Withhold DDSP checkpoints without a verified weight license
status: accepted
date: 2026-12-27
owner: The Sourdaw team
supersedes:
    - 0035
sources:
    - .agents/decisions/0035-admit-direct-magenta-ddsp-checkpoint-downloads.md
    - src/infra/release/modelReleaseAdmission.ts
    - electron/protocol.ts
    - vercel.json
    - release/open-source-inventory.json
---

# 0077 - Withhold DDSP checkpoints without a verified weight license

**Accepted 2026-12-27.** Supersedes ADR 0035. ADR 0030's general exact-artifact admission rule and
every non-DDSP model-stack admission remain unchanged.

## Context

ADR 0035 admitted twelve exact DDSP checkpoint artifacts downloaded directly from Magenta by the
user's browser while explicitly recording that the checkpoint weight license was unverified.
Magenta.js's Apache-2.0 source license and its `magentadata` hosting bucket grant rights to code and
storage hosting respectively, not to the trained model weights.

Downloading and caching weights of unverified license into Sourdaw's local model storage and
invoking them on the musician's behalf creates an unlicensed reproduction risk. That risk is
unacceptable for a full product release, and a hash-pinned URL manifest does not establish a
copyright grant. ADR 0035's own reversal contract named the exact steps required if its admission
assumptions were withdrawn.

Self-hosting or mirroring the same weights on Sourdaw-controlled storage is not a remedy for the
missing license: it would turn Sourdaw from a direct-download client into a redistributor of
unlicensed weights. Issue #2595 must not be executed as a checkpoint mirror or self-hosting step
while weight licensing remains unverified. The ADR records this rationale in the repository instead
of a manual issue comment.

## Decision

- Set `MODEL_RELEASE_ADMISSION.ddsp` to `false`. The product admission gate stays closed, so DDSP
  instruments are not offered for download or rendering in the shipped product.
- Remove the Magenta checkpoint origin from `connect-src` in both `electron/protocol.ts`
  (`PRODUCTION_CSP`) and `vercel.json`, keeping the hosted web policy's `connect-src` aligned with
  the desktop shell.
- Remove the release-inventory external egress assignment for the Magenta checkpoint origin and
  reclassify the `ddsp-models` surface as `defer-behind-admission`, carrying
  `unverified:exact-GCS-checkpoint-artifacts` with no remote byte digest entries.
- Keep the neutral DDSP architecture and `src/modules/BrowserAi/models/DdspArtifactManifest.ts` in
  the repository unexecuted behind the closed gate so a future verified-license decision can
  evaluate exact artifacts again without redesigning the runtime.
- Anchor this withholding to the current manifest digest so neither the manifest nor the
  withholding decision can silently drift apart:

Withheld `DdspArtifactManifest` SHA-256: `6f39f28c5ad181ce246a368bb4764d5faf5c48c433150482b4429832eb3424ec`

## Re-admission requirements

Re-admission requires all of the following in a future ADR that supersedes this one:

1. Verified evidence of a license granting Sourdaw and its users the rights needed for the exact
   checkpoint weights, their distribution or download delivery model, and inference use.
2. A new exact artifact manifest with pinned URLs, byte sizes, and SHA-256 digests, and a recorded
   manifest SHA-256 matching the new admission decision.
3. Explicit download consent and verification before local publication or use, with unchanged
   fail-closed readiness checks.
4. Deliberate `MODEL_RELEASE_ADMISSION.ddsp` enablement and explicit, minimal CSP `connect-src`
   review for whichever delivery origin is admitted, plus release-inventory and legal-notice
   updates.

## Consequences

- Neither web nor desktop releases offer or fetch Magenta DDSP checkpoints; the renderer cannot
  reach the Magenta checkpoint origin over HTTP(S) under either shipped Content-Security-Policy.
- Users cannot download unlicensed weights through Sourdaw, and already shipped code paths refuse
  DDSP downloads and renders behind `MODEL_RELEASE_ADMISSION.ddsp === false`.
- Public legal notices and architecture documentation state that the checkpoint license remains
  unverified and that downloads are withheld rather than active.
- `checkReleaseInventory` (`pnpm test:release-inventory`, which runs on every PR CI profile) executes the live checks in `ddspModelsReleaseInventoryContract` and fails if `MODEL_RELEASE_ADMISSION.ddsp` is re-enabled, if `storage.googleapis.com` or `magentadata` is referenced in `electron/protocol.ts` or `vercel.json`, or if the public notice stops stating that downloads are withheld and the license unverified. `vercel.json` is also pinned by a `ddsp-models` path-addressed digest.
- `modelReleaseAdmission.spec.ts`, the Electron and Vercel CSP unit specs (Nightly unit shards or tooling runs), and `checkReleaseInventory.spec.ts` (tooling profile and Nightly) add unit-level assertions and temp-fixture tamper tests for the same invariants.
