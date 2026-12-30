# Review records

## Review bundles and publication

Run `pnpm review:prepare <pr>` in the protected primary checkout. It verifies its executing import
closure against `origin/main` before accessing reviewer credentials. The printed bundle contains
`manifest.json`, `diff.patch`, `review-size.json`, `pr.md` and merge-base `contracts/`. The manifest
binds the PR, base branch, merge base and head. Re-prepare when the head or merge-base context changes.

Write `review.json` in the bundle. An approval carries `format: "compact-v1"`, `event: "APPROVE"`,
a short public `body`, an empty `comments` array and head-bound `evidence` with `headSha` and
`claims` entries (`observable`, `verification`, `observed`). The public approval body is limited
to 600 Unicode code points. A request for changes carries `event: "REQUEST_CHANGES"`, a public body
and changed-line `comments` with `path`, `line`, `side`, `defect`, `consequence` and `done`.
Each composed inline comment must be one line and no more than 600 UTF-8 bytes; this byte limit
applies to the composed `defect`, `consequence` and `done` text, not to the request's top-level
body. Keep recorded text bounded and free of credentials. `APPROVE` must have no inline comments;
`REQUEST_CHANGES` must have at least one changed-line comment and must not carry approval evidence.
Do not include reviewer dispatch metadata. Independence is an operator duty, not an App assertion.

From the primary run `pnpm review:publish <pr>`. Before a fresh POST it verifies the live head,
governing merge base and exact patch. It persists a canonical `dossier-v2` containing the verdict,
findings and approval evidence, then binds the actual reviewer-App review and, for a valid approval,
delivery authorization. Exact replay checks the live public review and posts nothing. Recovery uses
the original journal and persisted dossier; it does not create a new review. Historical governing
revisions keep their original plan and dossier contracts. Their detailed guidance is available at
[the prior revision](https://github.com/jcosta33/sourdaw/blob/b5d946a2555371360555fce3217b053b2fe4ba90/.agents/skills/delivery-orchestration/references/review-records.md).

For a blocker found after approval, obtain a fresh independent review and write a `REQUEST_CHANGES` document at
`<bundle>/after-approval/<approval-review-id>/review.json`, then run
`pnpm review:publish <pr> --after-approval <approval-review-id>`. The original approval and dossier
remain intact. Repair and confirm the thread, then review the new head.

For an exact general-v1 approval published before the successful whole `Health gates` workflow,
obtain a fresh independent general review without changing the head or base. Write its fresh
`APPROVE` document at `<bundle>/after-approval/<approval-review-id>/review.json` and run
`pnpm review:publish <pr> --reapprove <approval-review-id>`. This explicit correction authenticates
the original dossier-bound reviewer App approval and requires its hosted submission timestamp to
strictly precede the earliest successful aggregate Gate completion in the complete run history. The whole exact-head workflow must
succeed, with no real failed attempt, a mergeable PR and no open threads. The supplemental approval
records its own authorization; the original caller document, dossier and public approval remain
unchanged. Delivery reads only that original approval ID's supplemental dossier and requires its
own latest live App approval. An incomplete correction cannot fall back to the earlier authority.
A genuine later blocker names the replacement approval's review ID with `--after-approval` and
uses its own `<bundle>/after-approval/<replacement-review-id>/review.json` round. Recovery authenticates
both the preserved root and the generated replacement, retaining every other candidate as evidence.
`--after-approval` remains reserved for genuine `REQUEST_CHANGES` findings. Replay posts nothing.
Recovery uses the same journal-bound supplemental document and never reposts; moved head or base
authorizes no delivery. When absent, unknown or conflicting mergeability retains the journal, resume
`review:publish:recover` with the printed retained owner after GitHub reports `MERGEABLE`.

A retained publication lock
is reconciled with `pnpm review:publish:recover <pr> --owner <oid>`.

A stack is reviewed against its bound parent; delivery to main still requires a landed and reconciled
parent. The ten-round advisory and escalation remain in [Review](../../../../AGENTS.md#review).

## acceptance.json: legacy pre-policy heads only

`review:accept` is a legacy route. Follow the governing historical revision for an eligible old head;
general reviews record authorization with the reviewer-App approval and do not use acceptance.
