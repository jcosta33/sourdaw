---
type: adr
id: 0071
title: One independent general review of the published change
status: accepted
date: 2026-12-16
owner: The Sourdaw team
supersedes:
    - 0054
    - 0057
sources:
    - .agents/decisions/0048-attributable-evidence-contract-is-frozen.md
    - scripts/reviewGeneralDossier.ts
    - scripts/reviewGeneralPublication.ts
    - scripts/deliveryReviewAuthorization.ts
---

# 0071 - One independent general review of the published change

## Decision

Obtain one fresh independent general review of the entire published diff at the exact head while CI
runs. The reviewer is independent of the author and earlier reviewers. They examine material risks,
relevant code and tests, and report findings or none with verification and limitations. Independence
is an operator duty; the reviewer App cannot verify private session identity.

For governing revisions carrying the general review marker at the verified merge base and its
trusted ancestor, publication derives `dossier-v2` from one verdict, inline findings and approval
evidence. It carries no stance, model, session or private candidate fields. A current reviewer-App
approval binds delivery authority to the head and record. The existing publication, repair, replay,
recovery and delivery fences remain. A general publication journal stores `general-v1:` followed by
a SHA-256 digest over the version, verified base and payload. Historical bare hexadecimal journal
digests retain their original interpretation and bytes. This replaces the draw floor and reviewer-tier rules of ADRs
0054 and 0057 for the new mode.

## Consequence

Review can start without a machine-generated risk plan. A changed head needs a new review and CI.
Existing `dossier-v1` bytes and historical admission remain governed by their original revisions;
ADR 0048's frozen format is not rewritten. A fresh head cannot opt itself into the new policy.
