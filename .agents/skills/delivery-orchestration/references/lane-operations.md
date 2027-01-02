# Lane operations

## Author lane setup

Use `pnpm lane:open` from the [claim procedure](../SKILL.md#a-claim). The default
is `.agents/worktrees/`. The command uses `git worktree add`, records the actual
author model as branch metadata and locks the checkout as `active:sourdaw-author`.
It stamps the author App identity without minting a token or running `gh`.
`pnpm lane:identity` restamps it.

Enable hooks with `git config core.hooksPath .githooks`. Use a conventional
`type(scope)!: subject` of at most 100 characters without control characters or
issue-closing keywords.

For browser work derive a lane-unique `SOURDAW_E2E_PORT` from the slug. Verify the
server belongs to this checkout through warmup and the UI scripts.

## Resume a missing unpublished lane

An explicitly designated incumbent can continue one active issue claim in a fresh lane after
the original unpublished directory disappeared. Operator authorization establishes who the
incumbent is: the shared operator credential, claim token, author lock and model do not identify
an internal author. This command grants no authority over another owner's work.

Both the original source and the fresh successor must use the default branch-derived path
`.agents/worktrees/<type>-<issue>-<slug>` created by ordinary `lane:open` without `--path` or custom
checkout placement. External checkouts and custom-named managed paths are outside this route.
Preserve the existing claim and the original branch, registration, administration directory and
retained index. Open one ordinary fresh native lane for the same issue with a new slug and default
placement. For this recovery only, leave the opener's ordinary `issue:claim` suggestion unused:
the existing claim stays active. From the protected primary, after this command lands, run:

```bash
pnpm lane:resume <issue> --claim <uuid> --from <absent-source-path> --expected-head <full-sha> --lane <exact-fresh-path>
```

The pinned command uses the existing verified operator session for read-only GitHub queries.
It requires exactly one current-epoch active claim, an open In progress issue, an absent managed
source with the expected retained head and matching index without unmerged entries, and one
distinct clean, unused native lane derived from main. Both branches must have no remote branch or all-state PR history. Foreign
locks, in-flight Git operations, changed identities, retained stack provenance, competing
same-issue lanes refuse. Existing owner holds and actual guard stops remain binding; admission
does not recover or clear them. The command adds no guard-receipt publication veto. It never
runs lane code, loads App credentials, mints an App token, changes a claim or writes to GitHub.

A private create-only receipt under the common Git directory's `sourdaw-lane-resumptions/`
binds the active claim comment, executed source pin, retained source administration/index/head
and fresh destination identity/branch/base. Exact replay leaves that receipt and all custody
state unchanged. Conflicting or partial receipts remain evidence; do not overwrite or remove
them to obtain admission. A changed claim, branch, index or directory refuses. A later additive
main advance can replay while preserving the original receipt pin and verifying current ancestry.
Readback must confirm the current local and remote evidence before admission is reported.

Admission restores no patch and moves no branch, registration or index. The incumbent can then
integrate the verified surviving commits additively in the admitted fresh lane, recover any
separately verified edits within their existing authority, checkpoint coherent work, and use
normal `lane:publish --lane <exact-fresh-path>`. Keep the original missing registration and index
until the supported removal or stranding route applies. Published lanes use
[present PR custody](lane-adoption.md), with its separate eligibility rules.

## Checkpoint commands

For owned staging and checkpoint commits, run `node scripts/gitCheckpoint.ts add -- <paths>` or
`node scripts/gitCheckpoint.ts commit <git arguments>` from the lane. The command runs Git once
with the ordinary environment and hooks, inheriting its output and returning its exit status.

## Local cleanup after delivery

A fresh successful delivery attempts to remove only its identified local worktree and unchanged
local branch after receipt and tracker writes and release of the delivery lock. Git removes the
worktree without force. Changed, dirty, locked or otherwise protected lanes are retained.
A registered lane refused by Git remains available for inspection. When the exact lane remains
registered and clean, use `pnpm lane:remove <path>` from outside it after verifying its PR or
supersession proof. Remove the local branch separately when it is no longer needed.

Windows can also leave a folder after Git drops its registration. Keep the folder and branch for
owner inspection. Automatic delivery records no remainder ownership. Manual removal can recover
only previously recorded native remainders, and its Unix activity census is unavailable on Windows.
A cleanup failure does not undo delivery.

The copied macOS launchd job remains runnable until its authorized owner disables and boots out
`com.sourdaw.lane-cleanup`. Its installed plist is
`~/Library/LaunchAgents/com.sourdaw.lane-cleanup.plist`. The owner can inspect it with
`launchctl print gui/$(id -u)/com.sourdaw.lane-cleanup` and
`plutil -p ~/Library/LaunchAgents/com.sourdaw.lane-cleanup.plist`. After verifying the job,
the owner can use `launchctl disable gui/$(id -u)/com.sourdaw.lane-cleanup` and
`launchctl bootout gui/$(id -u)/com.sourdaw.lane-cleanup`. This change performs no teardown.

## Remove or strand a lane

Run `pnpm lane:remove <path>` outside the lane; its author lock remains until removal succeeds.
Removal requires a clean lane holding exactly one PR's head whose work reached `main`, either
merged directly or through `pr:supersede`'s receipt naming a merged replacement; a receipt stops
counting once the old PR is reopened at or after it. Removal and `lane:prune` never treat
credential-shaped ignored files (`.env*`, `*.pem`, `*.key`, SSH keys, `.npmrc` and the like) as
disposable, except inside `node_modules`. Other closed PRs
are abandonments: use `lane:strand` to preserve their unlanded work. It refuses open PRs or
uncommitted work, pins the abandoned tip at `refs/sourdaw/strands/<lane>` before writing the receipt
or removing anything, and records it, with that ref, in a receipt in the primary checkout. It refuses
when that ref or a same-lane receipt already records a different head; a retry at the same head
reuses both. After writing the receipt it
removes the worktree and deletes the lane's local branch with `git branch -D`;
`git branch <name> refs/sourdaw/strands/<lane>` revives the work. `lane:remove` leaves the local branch: delete it after removal.
Both commands accept a lane that is still registered but whose folder is gone. They resolve it from
the worktree registry, apply the same lock, ownership and open-PR checks to its registered head,
and require its retained regular, nonempty index to match that head. A missing, invalid, redirected
or changing index refuses cleanup of that lane; failed Git or filesystem reads leave inspection
incomplete. Staged changes refuse as uncommitted work. Each preserves the registration; restore or
recover the retained work before cleanup.
Both commands still refuse an in-flight operation recorded in its administration directory and
unregister the lane natively only after these proofs pass.
When `lane:remove` unlocks an author-locked branch lane or an owned detached review lane (under
`.agents/review-worktrees/` or expected `.agents/worktrees/` review paths, whether unlocked or
`active:sourdaw-author`-locked) and native `git worktree remove` fails after Git has already dropped
the worktree registration while leaving the directory on disk (with or without `.git`), it records
durable remainder ownership under the common Git directory (`sourdaw-failed-removal-ownership/`),
including the incomplete-deletion digest and failure reason. Retrying `pnpm lane:remove <path>` (or
the manual removal command re-proves live PR/supersession ownership (or merged-to-`main` PR proof for
detached review lanes) and deletes only that exact unchanged directory, refusing unknown owners,
foreign locks, symlinked roots or targets, replaced, recreated, tampered, or dirty-changed
remainders.
