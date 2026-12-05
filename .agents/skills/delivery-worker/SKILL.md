---
name: delivery-worker
description: Operate the delivery worker role with a persistent local tree.
---

Use `pnpm delivery:worker <action> --store <absolute-outside-checkout-SSD-path> --actor <actual-session-id> --input '<JSON>'`. Each actor is a caller attestation, not authentication. Keep passwords, credentials, transcripts, and private reviewer prose out of the store. Use actual runtime receipts; never claim a launch without one. The tree does not publish or grant GitHub authority.

All actions use the explicit store, for example `/Volumes/Development/.agents/artifacts/sourdaw/pilot-tree`. `resume` is read-only. Handoffs have version 1 and adjacent owners only. Send brief decisions, evidence, and risks rather than transcripts. Runtime dispatch is operator-driven: reserve once with stable handoff or head and stance, launch only on granted=true, and reconcile a pending ticket using record-dispatch; never relaunch an ambiguous pending ticket.

A worker may `standalone` with projectId, sliceId, lane, branch and intended coder actor, without a manager session. Read the repository and give the coder a handoff specifying exact files, symbols, patterns and steps, invariants and validation. Workers own design and quality but do not edit production files. Use Sol for difficult work, cheaper models when adequate and actually available.

After the coder commits, `review-diff` emits the full patch plus baseSha, headSha and digest. Read the whole patch, then `signoff` with sliceId, baseSha, headSha, digest, reviewedFullDiff=true and decisive evidence. A changed head or merge base requires a fresh review and signoff. Reserve a blind ticket using sliceId, headSha, stance and bundle. The reviewer receives only the neutral stance and fixed bundle/head, never the worker brief or other reviews. For a PR-bound slice, its canonical protected review bundle and manifest must match the lane range. An unbound bundle is only a local test handoff, not a trusted publication bundle. Follow existing governing review and publication rules, including stance floors and cost ceilings. Adjudicate findings and re-brief the coder for repairs.

`record-dispatch` requires sliceId, ticket id, outcome `session`, sessionId and actual model; or outcome `handoff-only` when no live session was launched. Never invent a model or session. Reviewer tickets carry session `{id, headSha}` suitable for review records.
