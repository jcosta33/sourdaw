---
type: adr
id: 0080
title: Reviewer-model diversity is advisory, not a publication gate
status: accepted
date: 2026-12-29
owner: The Sourdaw team
sources:
    - scripts/reviewerModelDiversity.ts
    - scripts/reviewApprovalContext.ts
    - scripts/reviewDocumentParser.ts
    - scripts/reviewDossierPublication.ts
    - scripts/__tests__/reviewerModelDiversity.spec.ts
    - scripts/__tests__/publishReview.spec.ts
    - scripts/__tests__/reviewDossierPublication.spec.ts
    - .agents/decisions/0054-proportional-machine-checked-review-floor.md
    - .agents/decisions/0057-fresh-review-draws-stay-within-the-low-cost-tiers.md
---

# 0080 — Reviewer-model diversity is advisory, not a publication gate

## Context

ADR 0054 required a fresh publisher to refuse a review whose `reviewerModel` or draw model matched
one of the pull request's authoring models unless the document supplied `modelExhaustion` and the
body named that reviewer model. ADR 0057 retained that clause alongside the economy and standard
draw tiers, and the 2026-12-05 addenda to both records added the pinned blind-session opt-in for
same-model draws. Those clauses treated reviewer-model diversity as a rule the publisher must
enforce.

On 2026-12-29 the owner set the policy: reviewer-model diversity is a preference, not a rule. Some
harnesses cannot offer a different reviewer model, and that is acceptable. What matters is that the
reviewer is blind, bears no context or bias toward the existing implementation, takes an adversarial
stance, and checks the review against an explicit list of requirements.

## Decision

1. Model diversity is advisory. `review:publish` admits a fresh same-model review without
   `modelExhaustion`, without naming the reviewer model in the published body, and without another
   model. Publication reports a non-blocking `reviewer-model-advisory` line when a recorded
   `reviewerModel` or draw model matches an authoring fence after case and width normalisation.
2. `reviewerModel` remains required on fresh reviewer publications as the recorded identity of the
   model that performed the review. Model spelling, draw-tier ceilings and the stance floor remain
   checked.
3. `modelExhaustion` is an optional historical reason. It remains parsed and validated when
   supplied. It is persisted on author-matched draws or as a round limitation only where the
   existing derivation records it (a non-opted-in base with an author-matched reviewer model); on
   an opted-in blind-session base even a supplied reason is not recorded. Records that carry a
   reason still replay, and a replay with a changed reason still fails. A same-model build with no
   supplied reason records neither exhaustion nor the fallback limitation.
4. Every other review control stands: a fresh independent review at the exact head, author and
   earlier-reviewer independence, blind review, the reviewer's explicit requirements checklist and
   adversarial stance, draw tiers, stance floors, opted-in head-bound blind-session receipts, and
   the publication and delivery controls. Nothing here weakens or removes them.
5. This record supersedes only the reviewer-model diversity, exhaustion, and public-attribution
   clauses of ADRs 0054 and 0057, including their 2026-12-05 addenda. The other decisions in those
   records stand. Same-model advisory admission applies to every fresh reviewer publication; only
   the blind-session opt-in remains selected at the verified governing merge base.

## Consequences

A harness that can offer only the author's model can still publish an admitted fresh review; the
operator sees the advisory and keeps the remaining controls. Historical records that store an
exhaustion reason stay readable and replayable, and a changed replay reason still fails. New
same-model records carry no exhaustion field or fallback limitation unless the existing derivation
records a supplied reason; on an opted-in blind-session base even a supplied reason is not
recorded. Reviewer-model variety remains a preference expressed in the advisory, not a condition
of publication.
