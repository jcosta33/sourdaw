# Lane publication and maintenance

Follow the [delivery path](../SKILL.md#delivery-path) to open and publish a lane. Consult this
reference for branch, claim, title, body, and tracker behavior.

## lane:publish mechanics

A lane branch is `<type>/<issue>/<slug>` or `<type>/<slug>`, where `<type>` is a
conventional-commit type (`feat`, `fix`, `chore`, `docs`, `test`, `refactor`,
`perf`, `build`, `ci`; never `style`) chosen at `lane:open --type`. The legacy
`agent/<issue>/<slug>` and `agent/<slug>` shapes of lanes opened earlier are
recognized by every script exactly as typed ones are; new lanes never use
`agent/`. `parseLaneBranch` in `scripts/prContract.ts` is the one reader: only
the first segment is the type, a numeric middle segment without a leading zero
is the issue (a number inside a slug is never an issue), and a slug is
dash-joined lowercase words that is never purely numeric, so `fix/12-beat` is an
issueless slug and `fix/12/34` is refused. A name is at most 100 characters
(`MAX_LANE_BRANCH_LENGTH`). Any other name, an unknown type included, is not a
lane branch.

An issue number resolves its lane by that parsed issue segment, across types and
legacy prefixes alike (two lanes carrying the same issue need `--lane`); `--lane`
names an exact absolute lane root, which is what disambiguates write-disjoint
lanes sharing one issue.

Off-convention legacy lanes refuse `--title` and remain push-only.

`lane:publish` targets `main` for ordinary lanes and the verified parent branch
for registered stack children.

Publishing gates authorship on exactly the commits it adds to the pull-request
branch (the notes ref the push also carries is the tool integration's own
channel, not publication the gate governs): the remote tip when the branch
already exists there at an ancestor of the head, otherwise the same base the
title derives from — always excluding what the resolved bases reach, both
origin/main and any stack parent head, because commits they already carry are
not the lane's to author. Every remaining commit, merges included, must carry
the author App's stamped identity as both author and committer (name and
email). The gate checks recorded git identity, not provenance: lane config can
forge it. A refusal names each offending commit and
email. Publication also refuses outright while the lane repository's shared
object store carries rewrites a push bypasses — an `info/grafts` file in the
common dir or any `refs/replace/*` ref — because `git log` follows the graft
file even with `--no-replace-objects` and the replace-refs disable applies to
the gate's read alone. The remedy: restamp with `pnpm lane:identity`, then —
only when the remote branch holds none of the lane's commits AND the
comparison base dominates every excluded base (it is origin/main itself, or a
parent head that already contains current main) — rebase from the comparison
base with
`git rebase --rebase-merges --exec 'git commit --amend --reset-author --no-edit' <comparison-base>`;
otherwise, when no offered rewrite can stay off base-side history, re-create
the named offending commits. Never a rewrite rooted at the remote tip: it
would replay base-side commits as the App.

Labels and milestone are written by the author App. The explicit optional repeatable
`--project <title>` flag links the pull request to each named project through the verified operator
credential: titles resolve case-insensitively against the live project listing, unknown titles fail
before any metadata write, and existing membership is left alone. Publication never inherits
project membership from the issue, derives it from the subject type, or routes issues automatically.
Project fields and statuses are untouched.

When a typed branch's type differs from the type of the title the PR will show
(the explicit `--title`, otherwise the newest lane commit on a first publish or frozen title afterwards),
`lane:publish` logs a `warning:` line and publishes anyway: the branch name
cannot change after `lane:open`, and a `feat` lane routinely ends on a `test:`
or `chore:` follow-up. `agent/` lanes name no type and never warn.

Author-locked off-convention branches (any name `parseLaneBranch` rejects) may publish via `--lane <absolute-path>`
only with an already open PR for that exact branch, proving it a genuine
stranded lane. This path only pushes; it never writes PR title or body and
refuses if the PR is no longer open when the push lands.

`pnpm lane:publish <issue | --lane <absolute-path>> --ready` transitions an
existing draft pull request to ready for review under the author App, bound to
the exact owned clean lane, branch, local and remote HEAD, expected base branch
(`main` or the verified stack parent), and immutable author App node ID. It does
not push commits and does not edit the title, body, labels, milestone, or
projects. Replaying `--ready` on an already-ready pull request at the same head
is idempotent and performs zero writes. Foreign authors, moved heads, wrong
bases, closed/merged or missing pull requests, dirty lanes, rewritten object
stores, and mismatched adoption custody fail closed with actionable refusals.

## branch:prune

`pnpm branch:prune [--apply] [--limit <n>] [--branch <name>]...` defaults to
dry run and deletes only branches whose work reached `main`: every PR on the
branch is closed and one merged into `main`. A branch whose PR closed unmerged,
or merged into another base, is kept, with one exception: the head of a pull
request that `pr:supersede` closed is deleted as superseded when all three hold.
First, exactly one closed pull request on `main` heads the branch at its tip, and
that pull request carries exactly one author-bot comment that parses as the
canonical receipt (`Superseded by #<n> at <40-hex-head>.`, matching the pull
request head; historical unbound `Superseded by #<n>.` receipts remain accepted).
The receipt names a replacement that differs from the pull request and is merged
into `main`. The pull request itself, not the replacement, must have been closed
once at or after the receipt by the author App and must not have been reopened at
or after the receipt. A comment from any other
account, or an author-bot comment that does not parse exactly, is not counted.
Second, GitHub's retained `refs/pull/<n>/head` equals the branch tip. Third, the
delete is the same compare-and-swap below, preceded by a fresh re-read of the
tip, listing and evidence. Evidence that is missing, fails the proof or cannot be
read keeps the branch and is logged as `supersession unproven` with its reason;
it never stops the run. A branch without exactly one closed pull request on
`main` at its tip is not superseded: it keeps its ordinary class and gets no such
line. A superseded branch follows the
same open base-dependent, measurement-holder, `--branch` and `--limit` rules as a
spent one. Deletion is a compare-and-swap on the
branch tip, so a branch that moved since the read is kept. Each
`--branch` narrows the run to that remote branch and refuses a name the remote
does not list; pass your own spent branches so a prune never decides another
agent's. It runs through the trusted launcher, so only from the protected
primary checkout. It retains a branch that is the last remote holder of a
measurement source revision a tracked table records, because the admission
resolves that revision by SHA and squash delivery never lands the lane head on
`main`. A recorded revision the remote independently confirms is gone is
reported by name and skipped, so one stale table entry cannot abort the run; a
branch that merely cannot be compared holds nothing and is passed over, while
any comparison that cannot be answered still refuses and deletes nothing.
Other branches are compared with a recorded revision only when a branch the run
could delete holds it or cannot be compared with it. Another branch holding the
revision counts as a survivor only when no `branch:prune` run could delete it,
and its supersession evidence is read at that point. A branch whose supersession
evidence could not be read, or whose base-dependent pull requests were not fully
listed (rather than carrying a proven open base-dependent pull request), does not
count as a survivor for another branch holding the same revision.
Ledger-measurement pair branches (`ledger-measurement/<head>/<main>`, exactly two full commit ids)
belong to no pull request, so the merged-PR rule never reaches them. A pair branch is deleted once
no run of it is queued or in progress and either its head is no open pull request's head (closed,
merged or moved past) or its `main` is no longer current main; a branch with a live run is always
kept, and an incomplete listing of open pull requests or live runs keeps them all. Live runs are
read again after planning and before deleting. No other name is ever touched by this rule.

## Issue claims

An issue-bound lane claims its issue in the same step: `lane:open` prints the command, and
`pnpm issue:claim <issue>` — run from the protected primary checkout — accepts only an open issue
whose native status is Todo. It posts one claim comment carrying a fresh lowercase-UUID token,
elects it from the settled timeline, rechecks that the issue is still open in Todo, and sets the
native status to In progress using the live planning-status id. It does not change labels or touch
projects; the native status is the workflow state. The winning claim comment remains on the issue
as the claim record. If the native-status write fails after the claim wins, the comment stays and
the failure names the recovery: `pnpm issue:release <issue> --claim <token>`.

A v2 claim comment is `Claimed by pnpm issue:claim (sourdaw-claim:v2:<uuid>).`; old v1 comments
are still recognized. A close or reopen ends every earlier claim. A v2 claim also ends at the
release line appended to its own comment; a legacy v1 claim additionally ends when
`status:active` is removed. A later label edit never releases a v2 claim. `activeClaimTokens` in
`scripts/claimTrackerIssue.ts` is the one boundary reader.

After posting, a claim reads the timeline until two consecutive reads agree (at most four reads)
and wins only when its token is the only active claim. Any other claim withdraws its own comment
and refuses, naming the other claim comments; two simultaneous claims can both refuse and never
both win. The winner rechecks the issue's open Todo state before writing and withdraws its own
comment if that changed. `pnpm issue:release <issue> --claim <uuid>` edits only the matching
active claim comment to append its release line, verifies no active claim remains, and sets the
native status to Todo; a replay from the already released comment is accepted when the native
status is not Backlog. Backlog is a handback outcome and release leaves it alone. It requires
exactly one current-epoch active claim comment whose token matches the argument.

`pnpm issue:handback <issue> --pr <pr> --claim <UUID> --status <ready|tracking|needs-evidence>`
runs after a merged `--relates` PR for a still-open issue. Its initial native state must be In
progress or In review (GitHub may advance a claimed issue to In review when its linked PR is
ready), and it requires exactly one current-epoch active claim comment whose token matches. It
releases only the exact winning claim comment by `commentId`, appending the same `sourdaw-release`
line release writes, then sets native status: `ready` → Todo, `tracking` → Backlog + plain
`tracking`, `needs-evidence` → Backlog + plain `needs-evidence`; the plain label is added after the
status. It swaps no status labels and reads or writes no project board. Delivery proof and
successor checks are unchanged. The durable intent journal and per-boundary reads make crashes
replayable, and a repeat run at the final state writes nothing. A new active claim, a changed or
unexpected native state, a closed issue, or a missing or foreign claim comment refuses. Because
both release and handback require the exact claim comment, a label-only `status:active` issue with
no token can be neither released nor handed back; the migration allowlist is the explicit route
for those legacy rows.

An issueless lane's worktree and PR are the claim: choose a slug that names the change precisely and
publish early, before the head is final if needed. Work that outlives one lane or session — an
epic, or a hand-off to another agent — is filed first so each lane binds to the issue that
carries it; a change one lane can land stays issueless.

## Titles and pull request bodies

- **Title.** For conforming lanes (typed or legacy `agent/`), a first publish titles the PR from
  the newest non-merge lane commit, excluding everything reached by resolved `origin/main` and stack
  parent heads; it refuses a lane lacking one. The title then stays frozen through follow-up commits
  and merges unless `--title "<conventional-subject>"` supplies the creation or replacement title.
  The same effective title governs body validation, derived metadata, and branch-type warnings.
  Every publish, follow-ups included, also checks that newest lane subject against `TITLE_PATTERN`
  in `scripts/prContract.ts` (`feat`, `fix`, `chore`, `docs`, `test`, `refactor`, `perf`, `build`,
  `ci`; never `style`, one line, no control characters) and refuses with `pull-request title is not
conventional` when it fails. Every title source is also refused when it carries an issue-closing
  reference, because the title becomes the squash commit subject on `main`, so
  the newest lane commit needs a conventional subject before every publish, and on the first
  publish it is the subject the PR should show.
- **Body flags.** The body follows [`.github/pull_request_template.md`](../../../../.github/pull_request_template.md);
  the script controls format and rejects malformed bodies. A new PR requires explicit `--summary`
  and `--test`; on later runs a supplied flag replaces its section and an omitted flag preserves it.
  Updates also preserve existing prose under `Related issues & additional notes`, and refuse
  unsupported bodies (non-whitespace preamble before `What`, non-`None.` retired `Screenshots`
  content, content after `Related`) or bodies exceeding 4000 bytes before any remote write — shorten
  `--summary`/`--test`, or move lengthy notes into a PR comment and trim the PR body before retrying.
- **Product-scope How to test.** For a product-scope change — any handwritten path under
  `src/modules/`, `src/components/`, or `electron/` — write `--test` with
  user/reviewer-observable steps and their expected result, with an app launch folded into the step
  that uses it. Avoid narrating commands, specs, suites, or CI checks in that section.

Write the PR body for a teammate outside the session. Under template headings explain what changed
and why, without repeating the title, and how to test. How to test is the reviewer's script in the
app: what to open, click, play, or export, and what they should see or hear. Product changes carry
only those steps — unit, E2E, typecheck, lint, and CI runs do not belong beside them, because the
reviewer does not re-run them and the checks list already shows them. Internal or developer work
with no app surface exercises the tool an operator runs and what it prints or refuses, not the specs
covering it; only a test-only change names its specs.

When a screenshot helps the reader find a control or recognize an expected state, include it beside
the relevant written step in `--test`. Use an existing GitHub attachment URL and describe what
the image shows, for example `![Cue output selector in the mixer](https://github.com/user-attachments/assets/<uuid>)`.
To obtain the URL, an authorized uploader can drop a public-safe image into GitHub's PR editor
and copy the resulting attachment URL. GitHub hosts the image independently of the lane. The
step should still explain where to go, what to do and what to expect when the image is unavailable.
[GitHub file attachments](https://docs.github.com/en/get-started/writing-on-github/working-with-advanced-formatting/attaching-files)

Exclude session diaries, unpublished rounds, mutation tables, and test-run inventories. The author brief's approach and reasoning stay out of the body.

## Models and tracker metadata

A lane records its authoring model when opened: `--model <model>`, the lowercase public name of
the model itself, keeping every qualifier that distinguishes capability or edition within the
family (flash, mini, pro, air, codex, thinking) and dropping only deployment-routing prefixes and
date-snapshot suffixes. `lane:publish` labels the PR with the model's bare name and carries the
bound issue's milestone. `--milestone` overrides it by open title on any lane; leave it empty
when none applies. The repeatable `--project <title>` flag is the only project path: it links the
PR to each named project through the verified operator credential after case-insensitive live-title
resolution, leaves existing links alone, and never inherits from the issue or derives a project from
the subject type. The PR
carries the repository's descriptive labels: the bound issue's labels minus the `priority:` and
retired `status:` namespaces, or on an issueless lane one type label derived from the conventional
subject (`feat` → `enhancement`, `fix` → `bug`, `docs` → `documentation`); `--label <name>` adds
more by live canonical name, and descriptive labels are never created on demand — only authorship
labels are, identified by their `Authored by ` description.

If the author uses a different model, publish with `lane:publish --model <actual-model>`. This
replaces the recorded `branch.<branch>.sourdaw-author-model` and superseded `Authored by` label.

`lane:open` stamps `hplovecraft208[bot]`, keyed to immutable database ID 318698904, as the unsigned
commit identity without using a credential. Run `pnpm lane:identity` to restamp an older lane.

## Issue filing and reconciliation

If you encounter a problem or an area needing attention, handle it without filing an issue when it
is within your assignment, or when it is close to that work and a quick win. If it is outside your
scope and not a quick win, file an actionable issue. Do not file an issue for work you are about to
take on anyway. Issues are a backlog drawn from later, not a list of current work: create them for
posterity. When the owner explicitly asks for issue-led work, follow that request.

Use GitHub issues for planning handed to future agents. Never use a plan file.
Leave assigned legacy files in `.agents/specs/` until their work is done and add
nothing there. The public issue body is authoritative. Delete the local copy after filing.

Use the schema in `.github/ISSUE_TEMPLATE/*.yml`. Preview the fields before adding
`--create` to publish.

```sh
pnpm issue:file <template> --title "…" --fields <json> [--label <name>]... [--milestone <m>] [--create]
```

Attach parent and child issues as GitHub sub-issues after creation. Bound PRs close
their issue by default. Publish an individual slice with `lane:publish --relates`
to leave the umbrella issue open.

Every issue needs its priority and descriptive labels. `issue:file` requires at least one descriptive
label (excluding `priority:*`, `tracking`, and `needs-evidence`) on both preview and `--create`, and
refuses retired `status:*`, `project:*`, and `ci:*` labels. Generic forms without a default
descriptive label (`task`, `spec`, `research`, `audit`, `inventory`) require `--label <name>`, while
`bug_report`, `feature_request`, `epic`, and `change_plan` carry their own descriptive defaults
(`bug`, `enhancement`, `epic`, `maintenance`). On `issue:file`, set an applicable milestone by title,
never UI number (validation against **open** milestones rejects it before filing); leave it empty
rather than force a fit. The resolved template sets the native status on `--create`: bug_report,
feature_request and task to Todo; epic, spec, audit, change_plan, research and inventory to Backlog.
Backlog forms carry the plain `tracking` label, and `tracking` and `needs-evidence` are ordinary
labels on Backlog, not workflow state. A Todo form filed by hand in GitHub's UI must choose Todo,
whose default is Backlog. The four `status:*` labels are retired: forms and `issue:file` never add
them. Issue forms and `issue:file` never set project membership, and there is no project label or
automatic routing; labels are only the form's descriptive labels plus `--label`/priority handling.

The native tracker routes are claim, release, migration, handback and reconciliation.
`pnpm issue:claim <issue>` claims an open Todo issue by comment election and sets native status In
progress; `pnpm issue:release <issue> --claim <UUID>` releases that claim and returns native status
Todo; `pnpm issue:migrate-status [--apply] [--resolve-ready-conflicts] [--legacy-allowlist <path>]
[--retire-labels] [--json]` is the dry-run-first native-status migration. `--apply` writes only
unambiguous `set-status` and `add-label` rows after re-reading their pre-state, and re-plans to
verify they are `no-change`; conflicts, active claims, legacy label-only rows (`status:active` with
no claim token while native status is unset), and unrecognized native statuses are held and never
written. A recognized native status is authoritative even when a stale `status:active` label
remains: that row is `no-change`.
`--resolve-ready-conflicts` is the explicit second batch: without `--apply` it only reports the
candidate `conflict-native` rows; with `--apply` it resolves only workflow Backlog rows whose only
status label is `status:ready` to Todo, using the same lease, pre-state re-read, read-back and replan
mechanics. `--legacy-allowlist <path>` is usable only with `--apply`: `<path>` is a non-empty JSON
array of unique positive issue numbers, and every listed row must be `legacy-label-only-active`
(native unset, no token) or already cleared; it sets native Backlog only for the listed rows, with
no claim comment, no In progress, and no label change, and refuses the whole batch before any write
on a malformed list or any wrong class. Replaying the same list treats already-cleared rows as
done. `--retire-labels` deletes exactly the four retired labels only when every open issue is
`no-change` with a recognized native workflow status, then verifies they are gone. The dry run is
read-only and can run directly from the lane as `node scripts/migrateTrackerStatus.ts --json`;
`--apply` and `--retire-labels` require the trusted launcher and run under the shared tracker
mutation lease `withRepositoryTrackerMutationLease`.
`pnpm issue:reconcile` applies digest-guarded body edits and closures at delivery. Limit manual
`gh` writes to [operator corrections and eligible PR backfills](trust-boundary.md#identities-and-permissions).
Read live metadata with `gh label list` and `gh api repos/:owner/:repo/milestones`, never a
recorded list.

After a related slice delivered with `lane:publish --relates` merges, return its still-open issue
from the protected primary using the original exact current claim token and merged PR:

```
pnpm issue:handback <issue> --pr <pr> --claim <UUID> --status <ready|tracking|needs-evidence>
```

Choose `ready` when the next work is ready, `tracking` for ongoing tracking, or `needs-evidence`
when the next action requires evidence. The initial native state must be In progress or In review
(GitHub may advance a claimed issue to In review when its linked PR is ready); exactly one
current-epoch active claim comment must exist for this token. Delivery proof and successor checks
are unchanged: the original unedited current claim, the merged related PR and its exact immutable
native delivery receipt are required; a claim and PR created in the same timestamp second are
refused because their order cannot be proven. Legacy v1 or multiple receipts, newer claims,
successor work and incomplete inventories refuse. If a retained delivered worktree blocks handback,
inspect `pnpm lane:cleanup --status` from the protected primary checkout, preserve the lane and claim
while its owner reconciles the blocker, and replay the same handback only after native cleanup succeeds;
the exact delivered branch ref may remain.

Handback holds the same-primary sanctioned lease across the operation. It releases only the exact
winning claim comment by `commentId` (appending the `sourdaw-release` line), then sets native
status: `ready` → Todo, `tracking` → Backlog + plain `tracking`, `needs-evidence` → Backlog + plain
`needs-evidence`; the plain label is added after the status. It never swaps status labels and never
reads or writes a project board. The durable intent journal precedes the first write; each phase is
verified by a fresh read, and a later replay at any saved boundary continues without repeating a
write, with an already-final state treated as a no-write replay. A new active claim or any
unexpected state refuses. Since both release and handback require the exact active claim comment, a
label-only `status:active` issue without a token can be neither released nor handed back; the
operator allowlist in `issue:migrate-status` is the explicit route for those legacy rows. External
GitHub changes do not participate. Never blindly roll back or remove a malformed journal. Do not
experiment on live issues to verify this operation.

`issue:reconcile` performs the delivery-time reconciliation `deliver` does not perform itself, in two
modes: replacing exact text in an open issue's body (an `--edits-file` JSON array of 1–64
`{ "from", "to" }` entries, each `from` matching exactly once), or closing an issue as not planned
with one `Superseded by #<n>.` comment naming an open replacement issue. Both refuse unless
`--expected-body-sha256` equals the SHA-256 of the issue's current body. Follow the [operator limits](trust-boundary.md#identities-and-permissions) for later corrections.

## Stack synchronization

Publish a stack parent first. `lane:publish` validates the child descriptor as untrusted data and
targets the exact open parent head, or `main` after the recorded parent PR has merged. Landed-child
publication and approval require both the verified final parent head and its landed commit in the
child history. A moved, missing, ambiguous, closed-unmerged, or racing parent blocks publication.
`pnpm lane:sync-parent --lane <absolute-child-lane>` merges the verified current parent head into
only that clean owned child. After the parent squash lands, it merges the verified final parent head
first, then the exact parent squash commit, then fetched current `main`, preserving all parent and
child history while retaining later main edits and reversions. Resolve a conflict at any merge in
the child, commit normally, and rerun synchronization. Never rebase,
reset, force-push, cascade to siblings, or silently adopt a replacement parent. Deliver remains
bottom-up and main-only; sync the child, then publish and obtain fresh Gate and review.
Keep earlier slices related with `--relates` until closure is warranted, and verify the original
end-to-end outcome on the final combined head.

When a merge fails without conflicts (for example a missing or corrupted object), synchronization
leaves files untouched, records a bounded manifest under `.agents/lane-stacks/` naming each
materialized file's `(dev, ino, mode, size, sha256)` and Git state, and refuses subsequent syncs
until recovered. When the manifest is marked recoverable (`HEAD` unchanged, no `MERGE_HEAD`, no
unmerged paths, only verified regular untracked files), resolve the underlying fault first, then run
`pnpm lane:sync-parent --lane <absolute-child-lane> --recover-failure <failure-id>` (offline, no
GitHub auth required) to move only the verified accounted files by same-volume rename into the
manifest's quarantine directory, write `recovery-receipt.json`, and archive the manifest to
`manifest.json`. Foreign
untracked files and gitignored files remain untouched. Never run `git clean`, `git reset`, or retry
synchronization before resolving the underlying fault.

See [historical stack admission](../historical-stack-admission.md) for a child without a descriptor or fork marker.
