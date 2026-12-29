# Delivery checks

## Watching Health gates

- Observe CI while review runs. Before approval and delivery, require the entire `Health gates`
  workflow on the exact head to conclude `SUCCESS`. A green `Plan required checks` job alone is
  not the workflow result. A draft fails `Gate` without running the selected checks.
- Use one observer per PR; back off on read failures or use a connected reader that returns complete
  checks. Job pages can omit results: establish completion from the whole exact-head workflow or a
  complete check rollup, never a green subset, and do not rerun CI because a status read failed.
- A head that conflicts with its base gets no GitHub merge ref, so no `pull_request` workflow run is
  created and no check can ever appear: waiting on it waits forever. When `lane:publish` reports a
  conflicted head, read `gh pr view <pr> --json mergeable` and resolve the reported paths with a push
  before waiting; an `UNKNOWN` answer is GitHub still computing, so check it again rather than
  treating it as a conflict.

## Publication pacing

Run `node scripts/ciPublicationQueue.ts` for a one-shot, read-only snapshot of one recent page of
pull-request Health gates runs and one page of open pull requests. To inspect reported jobs for a
run in that sample, use `node scripts/ciPublicationQueue.ts --jobs <run-id>`. The optional job
sample is for that run's recorded attempt only. Workflow statuses and job statuses are separate:
a queued or pending workflow does not establish a queued runner job. Check job evidence before
attributing pending workflow pressure to runners. Jobs report only what GitHub
has exposed; neither sample measures all runner capacity or proves the repository is idle.

The snapshot compares each run's repository and branch to open PR heads. A matching SHA is current;
a uniquely associated older SHA is superseded. Missing, ambiguous or incomplete association is
unknown. Partial pages, unknown statuses, and unavailable data limit the observation. A missing job
sample differs from a complete empty page. Do not treat this snapshot as a delivery gate or poll it.

When the observed sample shows headroom, publish ready work as usual. When queued jobs show pressure,
prioritize changes that unblock merges, batch ready fixes for the same head, and consider deferring
optional churn. If data is unreadable or ambiguous, avoid inferring capacity and use lead judgment.
These are advisory choices, not author limits, automatic delays, or changes to delivery requirements.

## Workflow separation

Workflow separation is a security boundary. Owner-required `Gate` must pass on the PR head;
GitHub accepts `skipped` required checks and prefers the newest same-name run, so an event that
skips `Gate` can pass a red head (a `pull_request_review` trigger did, in production). Preserve:

- `.github/workflows/health-gates.yml` answers to `pull_request` `opened`, `synchronize`, `reopened`,
  `ready_for_review`, and `converted_to_draft`, and mints `Gate`. Its `gate` job and its assertion
  step carry `always()` so cancellation cannot skip the verdict. A draft still fails `Gate`: a
  skipped required check passes. Selected checks run only when the pull request is not a draft.
  The assertion requires successful scope and validation; cancelled or unexpectedly skipped checks fail. Do not add a
  trigger to this file, and do not rename `gate`. A later event in the same concurrency group
  cancels the in-progress run, and that cancelled `Gate` fails; a new push is that event.
- `.github/workflows/validation.yml` runs types, lint, boundaries, build, Rust,
  native checks, release inventory, PR diff secret scanning and dependency review
  for every non-draft pull request. It runs no macOS native addon parity proof: that belongs to
  Nightly's `native-parity` job, which builds the addon, requires the artifact the parity specs
  probe for, and runs the addon parity specs. Nightly and `release:proof:assemble` also run release
  inventory; the release owner still assembles proof before `release:cut`.
- No pull-request workflow runs end-to-end (Playwright) tests: the PR path has no browser matrix,
  smoke job or shared E2E build. Pull requests run no CodeQL analysis either: the Nightly
  security-extended job is the only CodeQL producer, so findings for pull-request changes are detected
  after merge. Full-history secret scanning remains in the nightly.
- `.github/workflows/nightly.yml` owns the schedule and dispatch events: the full train and the
  nightly failure report. It owns the complete unit suite, its coverage collection and aggregate
  (required by `deploy-web` and `nightly-report`), the full end-to-end train and the Browser AI WebGPU hardware
  proof, which gate the production deploy, and the macOS native addon parity proof
  (`native-parity` builds the addon, requires the artifact the parity specs probe for, and runs
  those specs), which the nightly failure report observes without blocking deploy. It is the only
  production web deploy — `vercel.json` disables the Git integration, so reaching `main` deploys
  nothing by itself.
- `.github/workflows/ledger-measurement.yml` answers to `workflow_dispatch` alone and only
  `pnpm deliver` dispatches it, on the pair branch `ledger-measurement/<head>/<main>` that points at
  the measured `main` commit. Its first step refuses every ref but exactly that pair branch, so it
  never runs on `refs/heads/main` and never writes the default branch's caches; its next step
  refuses a commit that `main` does not contain. It is not a required check: no gate workflow calls,
  waits on or reads it. Its merged tree is pull-request code, so it holds `contents: read`, reads no
  secret, checks out without persisted credentials and writes no cache; only
  `actions/cache/restore` may touch one, and the `setup-pnpm` composite keeps setup-node's
  package-manager cache off. `scripts/ledgerMeasurementWorkflowContract.ts` pins the whole `run:` body
  and `env` of every command step (the guards, the merge, the install and every enforcer), equal
  after trailing whitespace only, and refuses workflow- or job-level `env` or `defaults`, so no
  heredoc, function, conditional, `eval` or shell override can stop a guard from running.

No job outside `health-gates.yml` may be named `Gate`.

`scripts/prValidationScope.ts` records the affected validation profile and lint
plan with reasons. Documentation and explicitly known review tooling take the narrow profiles;
everything else keeps broad validation. No path selects end-to-end tests. The latest nightly is
the unconditional full-load end-to-end gate; rely on it instead of local E2E runs. A change that
touches only `tests/e2e/**` or `playwright.config.ts` still selects lint and boundaries. Required
selected jobs must succeed, and scope resolution or missing evidence fails closed.
The ruleset requires the single `Gate`; review must catch heads weakening their own workflow.

## Ruleset and shadow status

Read the live `main` ruleset; repository configuration, not this text, enforces it. It blocks
deletion and non-fast-forward, requires squashed PRs, one approving review and approval of the
last push, resolved threads, and `Gate` on the PR head. It is non-strict: unrelated `origin/main`
movement alone requires no merge or new review. Take `main` only for a real conflict, a mergeability
requirement or a verified causal fix under [Gate recovery](../SKILL.md#recovering-a-blocked-gate).
The new head requires fresh `Gate` and review.

Independently of the ruleset, `pnpm deliver` relies on the exact-head pull request's required
`Gate` for the checks CI already runs, and keeps only the local check that has no required-CI
counterpart. For a head whose merge base predates current `origin/main`, delivery creates an
isolated temporary worktree, merges the head with current `origin/main`, installs offline, and
runs the changed product unit specs (runnable specs under `src/**` and `electron/**`, excluding
the fixed product spec the `Gate` runs) under the focused resource guard. Its initial validation
point runs this before the receipt and its final point re-checks a moved pair before the squash
merge; when the merge base already equals current `origin/main` it does no work. A merge
conflict, offline install failure, or failing product spec refuses delivery, and the pull request
is not merged; the lane merges current `origin/main`, repairs the reported check, and publishes a
fresh head for a fresh `Gate` and review. The required `Gate` does not run changed product unit
specs; it runs only the fixed `deviceWriteBoundaryClosure.spec.ts` census. Delivery keeps the
narrow local product-spec check until required PR CI runs affected product unit specs (#10135).

`pnpm deliver` no longer repeats these checks the required exact-head PR `Gate` already runs:

| Removed local check                                                                       | Required exact-head PR CI job                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `typecheck`, `typecheck:test`, `typecheck:scripts`, `typecheck:e2e`, `typecheck:electron` | Validation `Types and contracts`                                                                                                                                                                                                                                                                                                    |
| Changed-file lint                                                                         | Validation `Lint`                                                                                                                                                                                                                                                                                                                   |
| Formatting/Prettier (never invoked by `pnpm deliver`)                                     | `Types and contracts` `checkAffectedFormat.ts`                                                                                                                                                                                                                                                                                      |
| Changed script-tooling unit specs                                                         | Validation `Review tooling unit suite` for tooling-profile pull requests, plus the pinned `releaseProof`, `agentDeliveryScripts` and health-gate specs in `Types and contracts`; `resourceGuardStorage.spec.ts` runs in `Guard storage census (macOS)` when guard scope applies. Nightly remains the complete unit-suite authority. |

Delivery still checks structural mergeability (`MERGEABLE`, refusing `CONFLICTING` or `UNKNOWN`
after its bounded refresh) and the lint-ledger crossing from fetched object data at both its
initial and final validation points before the squash merge. A conflict or an unadmitted crossing
refuses delivery, and the pull request is not merged; the lane merges current `origin/main` and
publishes a fresh head for a fresh `Gate` and review.

Dismissing stale reviews on push, requiring approval of the last push, the one-approval count, and
the source the required `Gate` check must come from are ruleset configuration, and only the trusted
ruleset command, `pnpm ruleset:harden`, may change them. It is a dry run that prints the planned
change unless `--apply` is passed. It plans against the live ruleset, refuses a change outside the
approved set — stale-review dismissal, last-push approval, `required_approving_review_count` = 1,
and `Gate` pinned to GitHub Actions, `integration_id` 15368, so no other identity's check or status
named `Gate` satisfies it — or one that adds a required context, captures the live ruleset's
canonical bytes as the rollback before writing, applies as the verified orchestrator User, and
reads back, failing unless all four are shown. It has no
throwaway-ruleset mode; the canary evidence #3002 requires for such a change is a live pull request
— a red `Gate` blocking a merge, fresh approvals required after each push, unresolved threads
blocking, and reviewer App confirmations resolving threads. Read the live ruleset rather than
assume any control is on. The reviewer's shadow status
(`pnpm review:shadow-status <pr> --head <full-sha>`) is deliberately non-required: it attests only immutable commit facts about the exact head, never a
verdict that another commit or a later push can inherit. No wave may make a CI context or a shadow
status context required, because a required context converts an observation into merge authority —
for the shadow status, that would erase the reason it exists.

## Validation order

`pnpm deliver` squash-merges only non-draft, structurally mergeable PRs after BOTH validation points
confirm the immutable reviewer Bot `APPROVED` the current head, with its recorded delivery
authorization binding that live reviewer approval, and all threads resolved. Approval counts or
matching logins cannot substitute for that actor identity. Merge executes as the immutable author
App; receipt and tracker writes retain their author App identities.

At both validation points `deliver` also holds the live pull-request title to the subject contract
`lane:publish` enforces (`assertConventionalSubject` in `scripts/prContract.ts`): it refuses a title
that is not conventional or that carries an issue-closing reference, because the title becomes the
squash commit subject and GitHub closes every issue a closing keyword names in a commit on `main`.
A title edited after publication is caught here. On a conforming lane, replace it with
`lane:publish --title` and keep the relationship in the body; typed and legacy `agent/` branches
are both conforming. `lane:publish` refuses `--title` on an off-convention legacy lane, one whose
branch matches neither form, which stays push-only, so such a pull request cannot be retitled
through the scripts: respin it as a conforming lane and close it with `pr:supersede` once the
replacement merges.

Head, head branch, base branch, body, canonical closing target, and stacked dependents must stay
stable between reads. `deliver` remains main-only and refuses any other base; reconcile a landed
parent through `lane:sync-parent`, republish the child against main, and obtain fresh review before
delivery. Do not merge any other way.

After a merge, once the delivery lock is released, `deliver` refreshes the commit-graph of the
primary's shared object store with `git commit-graph write --reachable --split`, bounded to 120 s.
The default `--split` merges small layers by git's size ratio and removes the commit-graph layer
files it replaced, which keeps the chain short; it never deletes objects, packs or refs. Git's own
`commit-graph-chain.lock` serializes concurrent writers, and the loser is reported on one line. A
failure or timeout of that refresh is reported on one line and never fails a completed delivery.

### Manual test report

Supply the report after final approval. Use the full commit SHA from the build or checkout you
exercised. Before submitting, check the report against each user-visible behavior changed by the PR.
Under `tested`, record the action and observed result of each passing check. Under
`untested`, name each behavior you could not exercise and give its concrete reason. Use an
empty array for the category with no entries. When every check is unavailable, explain each
limitation. A failed check returns the change to repair and fresh review.

For example, the following report describes a routing setting whose persistence was checked in
the app while physical output remained unavailable. Replace the placeholder with the tested SHA.

```json
{
    "head": "<full approved commit SHA>",
    "tested": [
        {
            "action": "Selected outputs 3–4 for cue, saved the project and reopened it.",
            "observed": "The mixer still showed outputs 3–4 for cue.",
            "outcome": "passed"
        }
    ],
    "untested": [
        {
            "behavior": "Listen to the cue mix on outputs 3–4.",
            "reason": "The available interface exposes only outputs 1–2."
        }
    ]
}
```

The report becomes public in the PR conversation. Keep its observations concise and suitable for
the tracker. Retry an interrupted open delivery with the same report for that head. A new head
requires new observations. Recovery of an already merged PR uses its historical receipt.

## CI admission

Snapshot-backed CI admission is advisory: successful, failed, pending, absent, cancelled, malformed,
or unavailable rollup evidence does not itself block delivery. GitHub still enforces the live
ruleset's required `Gate`; `deliver` refuses `BLOCKED` before any remote write, including receipts or
merge attempts. Independently of admission mode, `deliver` proves which `Gate` it relies on
(`validateGateProvenance` in `scripts/deliverPullRequest.ts`): no commit status may be named
`Gate`, every `Gate` check run must be the GitHub Actions job of a `health-gates.yml`
`pull_request` run on the exact head, the newest must be the successful `Gate` job of the newest
run, and no non-draft attempt on the head may have failed. A later green rerun never retires such
a failure; push a new commit. The squash commit message is the validated PR body. Dormant required-CI admission retains pinned workflow-derived gate and complete-rollup
rules from the launcher's pinned `origin/main` workflow copy; lanes cannot select or reshape it.

## Refusals and retries

GitHub structural mergeability independently gates base compatibility: delivery retries one
transient `UNKNOWN`, refusing conflicts or a second `UNKNOWN`.

A lint-ledger crossing is a file that `main` and the pull request both touched since their merge
base and that a lint ledger (`LINT_LEDGER_FILES` in `scripts/lintLedgerCrossing.ts`) binds. The
ledgers include the contract re-export baseline and historical dependency-boundary baselines (`.dependency-cruiser-known-violations*.json`),
which bind the `from` file of each row. A side touches a file by editing it or by changing what a
ledger records for it, so a ledger-only edit counts; when `main` changed the reachability baseline,
every pull-request file the reachability gate cruises crosses. A ledger that does not parse as JSON,
or a boundary baseline that is not an array of rows with a `from` path, refuses delivery.

The non-strict ruleset's `Gate` measured the head merged into an older `main`, so two green
measurements can squash into a red `main`. Delivery therefore admits a crossing only on a
`ledger-measurement.yml` run that merged this exact head into a `main` commit and ran every ledger
enforcer on the merged tree. `LEDGER_READERS` in `scripts/ledgerMeasurementWorkflowContract.ts`
classifies every file under `scripts/` or at the repository root that names a ledger, or imports a
file that reads one: a spec the measurement runs, a script a measurement step runs, a test helper
reached only through those specs, or an exclusion stating why it opens no ledger of the merged tree.
The health-gate spec derives that set and fails on a file the classification leaves out. A run
measures a pair (head, main) only when all of these hold:

- its workflow path is exactly `.github/workflows/ledger-measurement.yml`, its event
  `workflow_dispatch`, and its branch exactly `ledger-measurement/<head>/<head_sha>`: a run on
  `main`, or on a branch naming another head or another main, measured nothing;
- its run-name parses to exactly the pull request's head SHA; a display name alone identifies
  nothing.

A pair's runs reach a verdict or reach none:

- A first attempt that concluded `failure` is final for its pair, and so is any rerun (attempt above
  one): deliver never reruns, so a rerun can only retire an earlier verdict. A later run of the pair
  never retires either. For the exact (head, current main) pair delivery refuses, names that run, and
  never dispatches the pair again: merge current `main` into the lane and publish.
- A first attempt that concluded `success`, whose check suite belongs to GitHub Actions' immutable
  app and whose one `Measure the lint ledgers` job succeeded, is a success verdict.
- Every other outcome — `cancelled`, `timed_out`, `startup_failure`, `skipped`, `neutral`, `stale`,
  `action_required`, or a success without that job's success — measured nothing. It neither admits
  nor blocks, and the pair may be dispatched again on the same pair branch.

Delivery admits a success of the exact pair, or a success of a pair on an older `main` with no final
refusal, when that `main` is an ancestor of the current one, `main` has crossed nothing the pull
request touched since, and the reachability baseline is unchanged since. A head's runs that share a
run number, or a listing that repeats a run id, refuse. While any run of the head is not yet
completed, delivery refuses and names it. Otherwise it dispatches the exact pair once and refuses
with the run's URL; rerun deliver after the run completes. A run the listing has not shown yet costs
at most one extra dispatch per invocation, and the next invocation sees it pending. An empty
crossing reads no measurement.

Every verdict is read without a time bound: a pair's runs from a listing filtered to its own branch,
and live runs from one listing per not-yet-completed status, read in lifecycle order. Only the search
for older mains reads a fourteen-day window, and each older main it finds is judged from its own
pair listing, so a run outside the window can withhold an admission but never grant one or let a
settled pair be dispatched again. Every listing is read in full or refused: a listing whose pages
fall short of GitHub's reported total, as at its 1,000-result cap, refuses delivery.

The dispatch writes two things, both under a token minted for it alone with `actions: write` and
`contents: write`; an ordinary delivery's token never carries actions write. It creates the pair
branch with a plain `POST` to `git/refs` at the measured `main`, after checking that the fetched
`origin/main` is that commit or a descendant of it. It reuses a pair branch that already points
there and refuses one that points anywhere else; it never forces or moves a ref. It deletes the
head's other pair branches whose runs completed. It dispatches only after the branch stands, so a
failed creation dispatches nothing. Only names of exactly
`refs/heads/ledger-measurement/<40 hex>/<40 hex>` are ever created or deleted.

After a merge, delivery deletes every `ledger-measurement/<head>/*` branch of the delivered head
whose run is not queued or in progress; a failed sweep is reported and leaves the branches to
`branch:prune`. Pair branches of a pull request closed unmerged, or of a head the pull request moved
past, outlive their delivery: `branch:prune` deletes a pair branch once no run of it is queued or in
progress and either its head is no open pull request's head or its `main` is no longer current main.
A live-run listing that falls short of its reported total, or holds a run that names no branch,
keeps every pair branch. Lane cleanup never touches remote branches.

Delivery judges the crossing after the review checks, because a dispatch runs the approved head's
code. The initial check refuses before any remote write except the dispatch. The final in-lock check
repeats the admission against the final `origin/main`; a refusal there comes after the delivery
receipt is posted and leaves the delivery lock held, so recover it with
`pnpm deliver --recover-lock <pr> --owner <oid>`.

For a crashed delivery, repair, confirmation, closure, or review publication, follow the
operation-specific [lock recovery](repair-and-lock-recovery.md); recovery itself does not
perform the original operation.

## Generated artifacts before publication

Compare live diffs before editing and check mergeability before delivery. Separate
lanes may overlap on handwritten files, generator inputs, generated outputs, curated
records or measured baselines. Trace changed inputs to the fields and digests they
feed, including outputs awaiting regeneration. Use scoped generators in your own
lane. Resolve conflicts in the integrating lane and regenerate from merged inputs.
Preserve unrelated hand-curated evidence and measured baselines. Commit affected
outputs before publication and obtain fresh CI and review on the resolved head.

The canonical WASM artifacts are the Ubuntu-hosted build. Use the Hosted WASM artifacts
workflow, which now builds all four declared packages, for replacement files; the required
WASM artifact freshness job also runs on Ubuntu. Binaryen `wasm-opt` output is host-dependent, so
a local macOS rebuild alone cannot prove byte freshness and must not replace canonical Ubuntu
artifacts when it differs.

For local behavior diagnosis, run an affected WASM package with
`pnpm guard --profile broad -- pnpm <that package's wasm:* script>`, rewrite with
`pnpm wasm:manifest`, stage the affected artifacts, then run
`pnpm wasm:verify`. These local artifacts are not the canonical Ubuntu build. Use the
[release commands](../../../../AGENTS.md#checks) for affected inventory pins. PR CI owns full
inventory validation.

### Committed WASM

For committed wasm artifacts, consult `scripts/wasm-artifacts.ts` for package and build-script
names; they cannot be derived from crate names. Any non-test edit in a package's path-dependency
closure, including comments, puts it in scope for the required PR rebuild-and-compare freshness
gate: rebuild the package when its generated artifacts change, rewrite the manifest, stage
artifacts, then verify after staging. A changed declared output also selects its owning package,
and a manifest-only change conservatively selects all packages, so an output-only edit cannot
bypass the gate. Exception: root `Cargo.toml` contributes only canonical
profile tables, the workspace package table, patch/replace tables, the resolver line, and
closure-resolved workspace dependencies; new members, comments, and unrelated dependencies do
not. The manifest is a pure function of current artifacts and toolchain pins, so regenerating it
cannot hide stale artifacts; it records no crate-source hash. Identify every affected package
from `scripts/wasm-artifacts.ts`; rebuild each affected package when its generated artifacts must
change, then rewrite and verify the manifest. `pnpm wasm:verify` checks artifact/schema/toolchain
integrity, not source freshness; PR CI's required WASM artifact freshness job rebuilds affected
packages and compares the output with committed artifacts. Do not run `pnpm wasm:all` as a broad
local fallback.

### Release tracked sets

- **Release tracked sets**: the `gitPathspecs` of `GRAND_BOULE_RELEASE_REGISTRY` in
  `scripts/checkReleaseInventory.ts` reach outside the Grand Boule module into Transport MIDI
  scheduling, AudioEngine runtime and worklet files, and the command handler maps and argument
  keys. Two boundaries pin admitted bytes (`pinsAdmittedBytes`): the DSP source under
  `crates/daw-dsp/src/grand_boule` and ADR 0036. After committing an edit to either, run
  `pnpm release:restamp:tracked-set`: it refuses uncommitted changes in those boundaries, prints
  `release inventory already current` or each moved digest, and rewrites the inventory for you to
  commit. Editing a file in any other boundary needs no inventory edit: the inventory records only
  `tracked-set:<label>` for it, which moves when a boundary is added, removed, or renamed in
  `GRAND_BOULE_RELEASE_REGISTRY`. PR CI's release inventory check still refuses a boundary with
  no tracked, readable files.
