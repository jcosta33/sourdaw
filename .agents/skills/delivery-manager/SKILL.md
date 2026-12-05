---
name: delivery-manager
description: Operate the delivery manager role with a persistent local tree.
---

Use `pnpm delivery:manager <action> --store <absolute-outside-checkout-SSD-path> --actor <actual-session-id> --input '<JSON>'`. Each actor is a caller attestation, not authentication. Keep passwords, credentials, transcripts, and private reviewer prose out of the store. Use actual runtime receipts; never claim a launch without one. The tree does not publish or grant GitHub authority.

All actions use the explicit store, for example `/Volumes/Development/.agents/artifacts/sourdaw/pilot-tree`. `resume` is read-only. Handoffs have version 1 and adjacent owners only. Send brief decisions, evidence, and risks rather than transcripts. Runtime dispatch is operator-driven: reserve once with stable handoff or head and stance, launch only on granted=true, and reconcile a pending ticket using record-dispatch; never relaunch an ambiguous pending ticket.

One manager persists per project. Start with `init` input `{"projectId":"project-1"}`, then `register` slices with sliceId, lead, worker, coder, lane, branch, priority, budget and dependencies. `prioritize` changes priority and budget. `attach-pr` binds a positive PR number once. Manager owns priorities and cross-area escalation, not code. Use Sol normally and Astra when complexity warrants, subject to actual availability.
