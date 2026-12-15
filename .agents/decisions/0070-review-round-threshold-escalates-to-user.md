---
type: adr
id: 0070
title: Review-round threshold escalates to the user
status: accepted
date: 2026-12-14
owner: The Sourdaw team
sources:
    - .agents/decisions/0056-expand-review-round-freeze-to-ten.md
    - .agents/decisions/0054-proportional-machine-checked-review-floor.md
---

# 0070 - Review-round threshold escalates to the user

## Decision

Reaching `REVIEW_ROUND_FREEZE_THRESHOLD` (ten reviewer `REQUEST_CHANGES` rounds) emits an advisory
escalation warning in `review:prepare`, `review:repair`, and `review:publish`. It does not refuse a
fresh reviewer publication. This supersedes the hard freeze in ADR 0056 and the hard-freeze clause
in ADR 0054. The threshold stays ten. Repair and confirmation remain available.

The warning tells the agent not to silently open a replacement pull request to bypass the limit.
The agent tells the user what is going wrong on the pull request and asks the user to decide
whether further review rounds are allowed, or whether to respin the change and close the original
with `pr:supersede` once a replacement merges.

## Consequence

A pull request can take an eleventh and later reviewer publication when the user allows it. The
freeze flag still names the observed count and the threshold. An unreadable public history logs
the flag as unreadable at publish time and never blocks. A recorded replay posts nothing and does
not log the warning again.
