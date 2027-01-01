# Lane operations

## Author lane setup

Use `pnpm lane:open` from the [claim procedure](../SKILL.md#a-claim). The default
is `.agents/worktrees/`. The command uses `git worktree add`, records the actual
author model as branch metadata and locks the checkout as `active:sourdaw-author`.
It stamps the author App identity without minting a token or running `gh`.
`pnpm lane:identity` restamps it.

Enable hooks with `git config core.hooksPath .githooks`. Use a conventional
`type(scope)!: subject` of at most 100 characters without control characters or
issue-closing keywords. Keep failed checkpoint receipts private.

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

## Checkpoint receipts

For owned staging and checkpoint commits, run `node scripts/gitCheckpoint.ts add -- <paths>` or
`node scripts/gitCheckpoint.ts commit <git arguments>` from the lane. The command runs Git once
with its ordinary environment and hooks, streams stderr, and prints a private receipt location and
writer PID. The initial private receipt must be created before Git starts; failure to create it
refuses the checkpoint. Once Git starts, a diagnostic storage failure does not change its result.

On Windows, diagnostics run in nested Jobs with an active-process limit. The caller owns the
unnamed inner handle, which is not inherited. Closing it requests termination of its members.
The named outer Job retains accounting and provides a termination fallback. Handle closure alone
does not prove that processes exited. The caller checks the direct process handle and outer
active count within a bounded teardown. If launch or teardown remains unresolved before Git starts,
the receipt records zero writer attempts and the command refuses the writer. No further observer
is launched. A known zero-start or a proved-drained failure permits one ordinary Git attempt.
An unresolved observation after Git starts leaves the actual Git outcome unchanged. Retain the
receipt and private partial evidence for investigation. Windows requires an explicit
`SOURDAW_CHECKPOINT_DIR` outside the checkout on the same drive. Tracked working-tree discovery
is unavailable on Windows because content comparisons can run configured filters.
Receipts contain selected source and index hashes, Git metadata, bounded stderr and a
stall observation; retain them when a checkpoint fails. They may contain private paths and Git
output. They default to the artifact workspace named in the root agent rules: discovery resolves the
primary checkout as the parent of `git rev-parse --git-common-dir`, then compares the primary and home mount points
from strictly parsed `df -P` output. Same-mount artifacts use the home directory; otherwise they use the primary
checkout's mount. Unsupported or malformed discovery, including a primary checkout that is itself the mount point,
refuses the checkpoint before receipt creation or the Git writer and requires an explicit `SOURDAW_CHECKPOINT_DIR`.
That override bypasses discovery and chooses a private directory outside the worktree. The watchdog does not stop a
stalled writer or prevent Trace2 backpressure. Writer sampling uses a
best-effort PID and start identity check; the check is not atomic and the process can exit or its
PID can be reused before sampling. Shared receivers are never sampled. A failed
syscall pathname requires separately authorized observation arranged before the write; a receipt or
later trace cannot recover it. Do not retry an unchanged failure or change a shared daemon to collect
evidence.

## Local cleanup after delivery

Successful delivery queues local cleanup after merge, receipt and tracker bookkeeping and after the
delivery lock is released. A delivered PR stays delivered when its lane is protected or cleanup is
pending. The deterministic `pnpm lane:cleanup` worker also discovers missed deliveries and merged
legacy detached lanes under `.agents/review-worktrees/`; it never creates review worktrees.
The explicit `pnpm lane:cleanup --retry-queued` retries only existing nonterminal records, respecting
record and shared inspection deadlines without discovering new lanes.
It reuses `lane:remove` with fresh exact-head merge or native supersession proof, a directory identity
fence, clean/untracked/ignored-data checks, no active Git operation, and a complete open-file/process
inspection. Unknown activity, unavailable GitHub inspection, foreign locks and changed identities
retain work. Safety refusals recheck on the normal schedule; unavailable inspection uses capped
backoff. Successful delivery wakes its matching head without bypassing shared inspection backoff.
An old queued identity never authorizes a replacement
lane; discovery gives the replacement its own record and fresh proof after a delay.
Cleanup also retires registered lanes whose folders are gone by binding them to their surviving
administration directory identity, without ever treating a recreated folder as the same lane.
The explicit `pnpm lane:cleanup --reconcile <record-key>` records terminal reconciliation only for
an exact protected replaced identity whose path and registration are freshly absent; it preserves
the record and all guard, branch, index, archive, and lock custody and performs no removal.

Install or refresh the macOS user job with `pnpm lane:cleanup:install` from an approved current
checkout. It runs at login and periodically, using a verified `origin/main` runtime under the primary
checkout's gitignored `.agents/lane-cleanup/`, independent of removed author lanes and primary
working-tree drift. Installation may refresh only the protected primary
trusted GitHub-write bootstrap module from approved Git objects when it matches HEAD/index or the
exact previously installed approved blob; local launcher edits and staged changes refuse. This is
the sole tracked-primary installation exception; every other primary edit survives. The installed
job performs no dependency install. The worker preserves common Git exclude entries while
excluding only its operational namespace when the primary's tracked ignore rules are older. Inspect
`pnpm lane:cleanup --status` from a current checkout, the records and historical logs in that
directory, `~/Library/Logs/Sourdaw/lane-cleanup/worker.log` and `worker-error.log` for current
worker output, and `launchctl print gui/$(id -u)/com.sourdaw.lane-cleanup` plus the macOS system log
for launchd initialization failures. The job starts with the canonical home as its working directory
and opens its logs on that volume before Node accesses the primary checkout. Grant the pinned Node
binary Removable Volumes access for an external primary only when the macOS privacy log identifies
its denial; use Full Disk Access only when that denial requires it. The worker can run directly
where process inspection is available; the scheduler installer explicitly requires macOS.

If launchd cannot initialize the new job, the installer boots it out, restores and re-bootstraps
the previous plist when one existed, or removes it otherwise, then fails with the remediation.
After verifying the first launch, it prunes superseded runtimes. Each worker execution checks
the runtime and manifest against approved Git objects and requires only Node and existing Git and
GitHub CLI executables.

The worker serializes through Git compare-and-swap. It recovers only a proven-dead worker and
writes pending, protected, or removed records before attempting removal. The records authorize no
deletions. Failed delivery never attempts cleanup.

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
`pnpm lane:cleanup`) re-proves live PR/supersession ownership (or merged-to-`main` PR proof for
detached review lanes) and deletes only that exact unchanged directory, refusing unknown owners,
foreign locks, symlinked roots or targets, replaced, recreated, tampered, or dirty-changed
remainders.
