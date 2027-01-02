---
name: delivery-orchestration
description: >-
    Follow Sourdaw's native lane, review, publication, delivery, and cleanup workflow.
    Load before orchestrating a Sourdaw change or running a review or delivery script,
    including a single command. Covers trusted primary routes and recovery procedures.
---

## Purpose

Follow this path from claim to cleanup. The root agent rules govern ownership,
checks, delivery and review. Fix a script refusal at its named cause and retry through the
same route.

## Command reference

[Commands and flags](references/commands.md) includes maintenance, recovery and closure.

[Claim-versus-state advisory](references/claim-state-advisory.md) checks an operator-facing
message's claims across an enumerated state table before dispatch; its readings are advice, never
a gate.

### Protected primary package route

Run these commands from the protected primary checkout:

- Lane and tracker operations — `lane:publish`, `lane:resume`, `lane:sync-parent`, `issue:claim`, `issue:release`,
  `issue:migrate-status`, `issue:handback`, `issue:reconcile`, `branch:prune`, `pr:supersede`, `pr:retire`.
- Session boards — `session-board` creates, lists, adds to and retires one session's board.
- Review and delivery — `review:publish`, `review:publish:recover`, `review:repair`,
  `review:confirm`, `review:shadow-status`, `deliver`.
- Release and ruleset — `release:cut` and `ruleset:harden`, which plans without `--apply`.
- Legacy only — `review:accept`. See [legacy admission](references/review-records.md#acceptancejson-legacy-pre-policy-heads-only).

The launcher runs these scripts from a pinned GitHub `main` snapshot and treats lane files as data.
It refuses another working directory with
`trusted GitHub writes must be launched from the protected primary checkout`.
[Launcher trust boundary](references/trust-boundary.md)

Check the [identity and manual write limits](references/trust-boundary.md#identities-and-permissions)
before any GitHub write. Read-only `gh` is available for live evidence.

Run `review:prepare` from the protected primary too. It runs outside the launcher, checks only its
own relative-import closure against `origin/main` after imports evaluate, and reads reviewer
credentials after the check. When the primary check fails, report the blocker.
[Bundle preparation](references/review-records.md#review-bundles-and-publication)

### Session boards

A session board is a user-owned GitHub Project scoped to one orchestrator session. Its membership
is not a claim and the board is not workflow truth: native Issue.status stays canonical for real
issues, while a draft's Project Status is its only state. Use `pnpm session-board` from the
protected primary for the board lifecycle; `issue:claim`, `issue:release` and `issue:handback`
apply only to real issues. [Session boards](references/session-boards.md)

## Delivery path

### a. Claim

1. Check `git worktree list` and `gh pr list --state open --json number,headRefName,files` for an
   existing claim or overlap. Inspect live diffs and trace changed inputs to generated fields.
   Apply the root agent rules on lane overlap for delivery.
2. Open `pnpm lane:open [issue] [slug] --type <type> --model <model>` with the
   author's actual model. For a host-selected location, add `--path <absolute-checkout-path>`
   and attach the printed checkout. Omitting the option uses the default lane folder. The command
   opens the lane from `origin/main` and stamps author identity.
   Stack only on a clean, committed, owned parent in this repository. Add
   `--stack-on <absolute-parent-lane>`. Publish the parent first and verify the combined
   outcome on the final synchronized head before main-only delivery.
   If opening prints a guidance warning, read the instructions at the named lane revision before proceeding.
3. For an issue-bound lane, run `pnpm issue:claim <issue>` from the primary. Only an open issue
   whose native status is Todo is claimable; a successful claim elects one claim comment and sets
   the native status to In progress. No status labels or boards are involved. Verify the claim
   succeeds before assigning work. For an issueless change, the lane and early PR establish the
   claim. Follow [tracker requirements](references/lane-publication.md#issue-filing-and-reconciliation) for longer work.

[Claim refusals](references/lane-publication.md#issue-claims) · [Stack procedure](references/lane-publication.md#stack-synchronization)

For an incumbent whose unpublished lane directory is missing, preserve its registration,
branch and index. Follow [same-owner admission](references/lane-operations.md#resume-a-missing-unpublished-lane)
instead of making or releasing a claim.

### b. Author the change

Follow [lane setup and checkpoints](references/lane-operations.md#author-lane-setup) in your owned lane.
Satisfy the native PR requirements in [step d](#d-publish).

Required PR CI owns checking. Do not run local automated validation checks: typechecking,
linting, dependency-boundary checks (dep cruiser), unit tests, end-to-end tests, builds,
formatting, or preflight. Booting the app, manual testing, and using the resource guard are not
local checks and are allowed.

### c. Before publishing

- Read the complete lane diff against the brief. In an ordinary lane use
  `git diff origin/main...HEAD`. For a stack use the resolved parent as base.
- Measure production additions and deletions across the full diff. Review tests separately,
  keep them with their behavior, and inspect resulting file sizes and direct folder counts.
  Split proposed changes by responsibility when necessary for review, preserving existing rules.
- Commit affected generated outputs before publishing. Check the
  [generation rules](references/delivery-checks.md#generated-artifacts-before-publication) for WASM,
  campaign evidence digests and release tracked-set pins.

### d. Publish

For an advisory queue snapshot before publishing, see [publication pacing](references/delivery-checks.md#publication-pacing).

From the primary, run `pnpm lane:publish <issue | --lane <absolute-path>>`. A new PR requires
`--summary "<what changed and why>"` and `--test "<how to verify and what to expect>"`.
Use `--lane` to disambiguate lanes for an issue. Use `--relates` for a slice that leaves its issue
open. The author must commit a conventional subject and a clean lane before publishing.

Write for a teammate outside the session. A product change with any handwritten path under
the domain modules, shared UI components or the Electron shell teaches what to do in the app and what to see or
hear. Put a launch in the step that uses it. For internal work, show the tool's observable result.
A GitHub-hosted screenshot beside a written step can help the reader find a control or recognize a result.
Only test-only changes name specs. [Titles, body rules and refusals](references/lane-publication.md#titles-and-pull-request-bodies)

### e. Start CI observation

Inspect the live [ruleset](references/delivery-checks.md#ruleset-and-shadow-status). For CI
changes, enforce [workflow separation](references/delivery-checks.md#workflow-separation).

Use one observer per PR for the published head. Check `gh pr view <pr> --json headRefOid,mergeable`.
Wait out `UNKNOWN`, and resolve `CONFLICTING` in your lane and publish before waiting for a run.
Start [the review round](#f-review-round) while CI runs. Continue independent work in other ready
lanes while either result is pending. Back off on read failures and follow
[Gate recovery](#recovering-a-blocked-gate) for a failed required check.
[Checks and conflict diagnostics](references/delivery-checks.md#watching-health-gates)

### f. Review round

From the primary, run `pnpm review:prepare <pr>` and use the printed bundle path. It binds the
head, base and merge base and includes merge-base contracts. Verify that the bundle names the
published head under observation. Keep that head fixed for the round. If the head changes, prepare
a new bundle, observe CI for the new head and start a fresh round. Re-prepare when base context
changes.

Read `manifest.json` and use the root agent rules copy in `contracts/` as the root policy. When a source it references
is absent from `contracts/`, resolve the link from the referring file's original repository path
and read `git show <baseSha>:<repo-relative-path>` using the manifest's merge-base SHA. Follow any
nested references at that same revision. Use the bundle's `diff.patch` and
`git show <headSha>:<repo-relative-path>` for the code and proposed guidance under review.

Obtain one fresh independent general review of the complete published diff at the fixed head.
The reviewer is independent of the author and earlier reviewers. Examine relevant code, material
risks and tests, report concrete findings or none, and state verification and limits. Do not start
the review without the requirements list that the [Reviewer brief](#reviewer-brief) describes. A
changed head needs a fresh review. The reviewer App verifies the public record and its bindings.
Disclose material failed, skipped or incomplete verification. For a blocker found after
approval, get a fresh independent review and use the [same-head follow-up](references/review-records.md#review-bundles-and-publication).
Follow the governing revision when it predates this policy.

### g. Validate findings

Validate findings against the reviewed head. Hold approval for unresolved blockers and publish
validated blockers before repair. See [review records](references/review-records.md).

### h. Write `review.json`

Write the round's only caller document in the bundle. Read the schema and worked examples from
the merge-base delivery guidance and its references.
`REQUEST_CHANGES` carries blocker comments on changed lines. `APPROVE` carries compact
head-bound evidence, a short reviewer-written body and no inline comments.
Keep credentials, private reviewer prose and sensitive logs out of the record.

When drafting the public approval, name what was observed and the result in its broadest
verification claim. Tie that claim to the structured evidence for the reviewed head. State the
boundary the verification reached, such as behavior measured in a test, an interaction recorded
by a test double, or a property established by source comparison. Narrow or qualify the claim
when the broader outcome was unobserved.

### i. Before any APPROVE publish

- Require `SUCCESS` for the whole exact-head `Health gates` workflow, `MERGEABLE` and
  zero unresolved threads. Use [repair](#k-repair) to clear eligible findings.
- Confirm CI and the completed review round in [step f](#f-review-round) bind the same live head
  and the round meets the pinned Review policy. Keep the compact body within 600 Unicode code points.

### j. Publish the review

From the primary, run `pnpm review:publish <pr>`. It posts as the reviewer App on the bound head.
**Post `REQUEST_CHANGES` before any repair dispatch.** A clean APPROVE records current-head
delivery authorization. A new push starts fresh CI and requires fresh review.
Find the publication, replay and refusal rules in the merge-base review-records reference.

### k. Repair

Only after publishing a validated blocker:

1. Start the [repair](#repair-brief). Reassess scope first if a new mechanism or outcome
   is needed. The author commits in the lane. Read the diff and publish through `lane:publish`.
2. From the primary, record each repair as author App with
   `pnpm review:repair <pr> --thread <thread-id> --head <full-sha> --commit <full-sha> --summary "<one line>"`.
   Leave the thread open.
3. From the primary, run `pnpm review:confirm <pr> --head <full-sha>`. The reviewer App resolves
   only threads with valid author records. Follow the refusal if confirmation resolves nothing.
4. Prepare a fresh bundle and obtain a fresh independent review of the new head.

[Repair eligibility, evidence and recovery](references/repair-and-lock-recovery.md#thread-resolution)

### l. Gate and deliver

Before submitting the mandatory manual test report, compare it with the approved PR diff. Write
each entry so it reads on its own; the receipt adds no Tested or Untested labels. For each changed
behavior you tested, record under `tested` what you tried and observed. For each behavior you did
not test, record under `untested` the behavior and a reason of the form "Did not test because ..."
that states the concrete obstacle: for example unavailable hardware or resources, or a change that
cannot be exercised through an available entry point. Do not describe automated tests, CI jobs, or
test-case results as that reason. For a test-only or other change with no manual entry point, say
that; do not list the new test cases. Manual testing is not required where it is impossible, but
the report is always required, including an all-untested report with each behavior and reason. A
revised head requires its own report.

#### Deliver the approved head

Confirm the whole `Health gates` workflow succeeded on the exact approved head. From the primary,
run `pnpm deliver <pr> --manual-test-report '<json>'`. Supply the approved head SHA and the report.
The author App posts the report in the delivery receipt and verifies the receipt before the squash
merge. [Report fields](references/delivery-checks.md#manual-test-report)

#### Validation order

[Live validations and delivery fences](references/delivery-checks.md#validation-order)

#### CI admission

[Gate provenance, workflow attempts and ruleset](references/delivery-checks.md#ci-admission)

#### Refusals and retries

[Mergeability, lint-ledger crossings and their measurement](references/delivery-checks.md#refusals-and-retries) ·
[Operation-specific lock recovery](references/repair-and-lock-recovery.md)

### Recovering a blocked Gate

Attribute unexplained failures to the change or a named pre-existing defect.
A pass on retry, including an infrastructure retry, leaves the failure unresolved.
Investigate vanished failures as defects in timing, ordering, isolation, state or
environment. Fix them, start a repair lane or file them with evidence. Name the
repair owner and verify how the blocked owner will learn that the fix landed.

GitHub can count a later green `Gate`, but `deliver` refuses a head with any
failed non-draft attempt of the `Health gates` workflow. Publish a genuine repair on a new head.

When a required check fails because of a filed defect, preserve the original evidence with the
owning issue: the run URL and attempt, full head SHA, failed check and matrix shard, relevant failure
excerpt, and any retained artifacts. Keep that failed run attached to the original head. A matching
issue, a green nightly, or a later successful attempt alone does not establish recovery.

Verify that a fix changes the cause in the code or check scope and that a regression test exercises
the reported failure conditions and outcome. For a scope defect, inspect the changed-path decision
and prove the resulting `Gate` still requires every selected check. A filed issue or a change that
merely touches a nearby path is not this proof. If no relevant fix is available, leave the pull
request blocked and the cause issue open with the failure evidence; there is no retry, empty commit,
scope exception, or delivery waiver.

After the verified fix lands on `main`, check whether its commit is already in the blocked
pull-request lane. If it is absent, merge that actual fix from `main` into the owned lane. This is
justified only when the fix changes the code or scope that produced the failure. Do not rebase or
add an empty commit to trigger another run. Publish the resulting head through `lane:publish`, then
require a fresh `Gate` on that changed code and a fresh review of the new head before delivery. If
the new check fails, retain the new failure as evidence and continue fixing the cause; do not rerun
it to obtain green. Diagnostic retries never replace the original failure or authorize `deliver`.

### m. After delivery

Use native proof before removal. Strand abandoned work to preserve its tip. If cleanup
is blocked, hand off the lane path, tip, branch if present and blocker to an accepting owner.

- If the validated PR body has a canonical closing target, verify that issue closed as completed.
  A `--relates` issue stays open. After native cleanup, follow
  [issue handback](references/lane-publication.md#issue-filing-and-reconciliation) for the original claim.
  An issueless PR skips this step.
- Delivery attempts lane cleanup after receipt and tracker writes and release of its lock. If
  cleanup is pending, run `pnpm lane:cleanup --status`; the scheduled worker retries. Manual
  removal is `pnpm lane:remove <path>` from outside the lane.
- Remove the leftover local branch with the applicable authority. Cleanup and `lane:remove`
  leave it in place. See [remove or strand a lane](references/lane-operations.md#remove-or-strand-a-lane).

#### Local cleanup after delivery

[Cleanup, launchd installation and diagnostics](references/lane-operations.md#local-cleanup-after-delivery)

## Briefs

### Author brief

Name the owned lane and applicable repository instructions. Commit through the checkpoint route
and satisfy the [native PR requirements](#d-publish), including product How to test steps where
required.

### Repair brief

Publish validated blockers before repair dispatch as required by [step j](#j-publish-the-review).
After repair, follow [step k](#k-repair), including a fresh review on the new head.

### Reviewer brief

Provide the exact head, bundle, request, governing contract and the list of requirements the pull
request is meant to fulfil. The request alone is not enough. State each requirement as a checkable
result, in neutral words, with its source (issue, owner's request, approved design or contract).
Add what must stay unchanged and what is out of scope. If a requirement changed during the work,
give the current one. Without this list the review does not start: whoever is responsible for
delivery writes it first from the issue, the request and the PR text.

Requirements are not a verdict. To keep the review independent, leave earlier reviews, findings,
verdicts, repairs and the author's own assessment out of the brief, including any the PR text
repeats. The bundle and the PR can hold these too: tell the reviewer not to read earlier review
records (`review.json`, `dossier.json`, `after-approval/`) in this or any other bundle, or the PR's
reviews and comments, and to treat `pr.md` as the author's claims, not as proof.

Ask the single independent general reviewer (no extra rounds) to examine the complete published
diff through four lenses, using the governing merge-base `contracts/` and applicable domain skills
for rule details:

- **Requirements**: judge each requirement as met, not met or not verifiable, with evidence.
- **Architecture & boundaries**: layer direction, contract barrels, single owner per rule, no
  vendor handles in public payloads, and no hidden baseline or ceiling growth.
- **Code craft & conventions**: explicit control flow, real types, no unsafe casts or silent
  fallbacks, no unnecessary abstraction or ceremony, and comments only for non-obvious "why".
- **Test evidence**: tests actually observe the claimed subject and fail when it breaks.

Reserve `REQUEST_CHANGES` for concrete faults (unmet requirement, boundary or invariant violation,
unsafe cast or swallowed error, real maintainability or complexity hazard, or non-observing test);
keep pure stylistic taste and optional polish non-blocking. The requirements list does not narrow
the review; the reviewer reports findings, observed verification and limitations.

## Freeze

Follow the Review policy and freeze and replay procedures from the [pinned sources](#f-review-round).

## References

- [Lane publication](references/lane-publication.md) for claim refusals, branch conventions,
  commit authorship, titles, bodies, metadata, stacks and `branch:prune`.
- [Lane adoption](references/lane-adoption.md) before taking custody of a released PR.
- [Historical stack admission](historical-stack-admission.md) for a child without lineage files.
- [Closure and retirement](references/closure-and-retirement.md) before `pr:supersede` or `pr:retire`.
