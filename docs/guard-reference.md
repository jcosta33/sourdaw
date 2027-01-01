# Guard and CI test infrastructure reference

Maintainer reference for the resource guard's storage, ownership, process and file-use census,
reclamation and explicit recovery proof, and for CI and nightly test infrastructure. Contributor-facing
testing instructions live in [docs/06-testing.md](06-testing.md).

The guard is available to maintainers and agents for resource checks around app boot and manual
testing, and for the CI infrastructure it supports. Follow the
[delivery workflow](../.agents/skills/delivery-orchestration/SKILL.md) for local-check guidance.

## Resource guard

### Storage

Each guarded command inherits `TMPDIR`, `TMP`, and `TEMP` before startup, pointing to its own
private directory under `<root>/.agents/artifacts/sourdaw/guard-storage/`, the artifacts root on the
primary checkout's drive (`resolveGuardStorageRoot`). `<root>` is the home directory when home is on
that drive, otherwise the drive's mount point, found by walking up from the primary checkout while
the device number stays the same. Storage stays outside every checkout because editors and indexers
that follow a checkout can open files commands write there, such as a packaged `app.asar`. Before
creating storage, the guard checks its existing ancestors for checkout markers and requires the
nearest existing directory to be on the primary checkout's volume. Automatic reclamation scans the
configured storage root, so directories left in the legacy `.agents/guard-storage/` stay until
removed by hand after their holders exit. Nested guards use separate directories and retain the
shared memory admission registry.
Normal exits, spawn errors, signals, and forced termination release storage only after the entire
tracked process tree is proven stopped. A process that survives forced cleanup is a leak and records
a guard-failure receipt that stops the lane. Stable storage obstructions also fail the run. These
include an unclassified live holder, nonprivate storage, denied or unusable inspection, an unreadable
ownership record, and a release that throws. A later incomplete census cannot clear the first stable
obstruction. The receipt records the census and `pnpm guard --recover` prints it.

When the tree is proven stopped and the census only loses transient evidence, the guard retains the
storage, warns with the path and census reason, and returns the command's status. The transient list
in `areTransientProofReasons` includes missed processes, temporarily incomplete `lsof` catalogs, the
census time bound, and unavailable process lists. On macOS a successful command can also retain
storage without failing when a complete census finds only external file holders. Every holder must
be present before the command starts and keep the same start second on both sides of the file catalog.
That second must be strictly older than the live supervisor.
Tracked process identities, child process groups, session tokens, or command and environment references
still block this outcome. Storage with a live holder stays in place and the guard signals no borrower.

### Reclamation

The warning names the actual payload path, including under `.claims/` after a reclaim moved it. Later
guarded starts can reclaim retained storage after its supervisor dies and the census proves it free.
Each start's automatic recovery has a bounded pass window for its candidates, leaves the rest for
later starts, and never reclaims a payload it cannot prove free. The direct and claimed-payload
passes each list and sort their candidate tokens (and the claims pass ensures its root) before
setting their deadline, so O(entries) enumeration and sort is uninterrupted startup work before the
pass window. Startup cost is that O(entries) enumeration and sort plus the pass window plus one
in-flight candidate's proof/rechecks, independently for each pass. It sorts the candidate tokens and
starts after the token recorded in a durable, advisory, non-UUID cursor file under the storage root,
wrapping to the first token at the end; each chosen candidate is persisted to the cursor before its
proof runs, so an interrupted guard keeps the advance. A stored cursor orders work only while its
destination can still be atomically rewritten. With a persistable cursor, sorted-token order and wrap
carry attempts through every candidate across starts. A missing, untrusted or unreplaceable cursor —
including a non-empty directory at the cursor path, or a failed cursor write — falls back to a start
offset drawn from a random source for that pass, so later starts vary in expectation; without a
persistable cursor there is no deterministic every-candidate guarantee, for example under a read-only
root. An empty non-symlink directory at the cursor path is removed only to place the atomic rename;
symlinks are never followed and no other path content is removed. Where no-follow, nonblocking opens
are unavailable, cursor inspection is unavailable and the pass uses its random fallback start.
Cursor state never proves an owner
free. A candidate in flight may finish its own proof and reclaim rechecks — on the dead-and-reclaimed
path up to three `sessionState` censuses, each with its own roughly five-second deadline — because
the window only gates starting the next candidate. Startup is therefore bounded by the enumeration
and sort plus the pass window plus that candidate's proof/rechecks, independently for each pass.
The guard never deletes old unowned system-temp caches.

### Ownership and recovery

New guard starts recover storage only after the supervisor and its descendants are proven dead.
Records bind UUIDs, process start identities, and directory identities. Atomic rename claims let
concurrent scavengers serialize one payload, and a claim retains its reclamation owner's identity
outside that payload until deletion finishes, so a second supervisor crash remains recoverable.
Live owners, reused or uncertain PID identities, malformed records, and symlinked ownership paths
are retained.

### Process and file-use census

Before claiming or deleting storage, Unix command/environment census also vetoes removal when a
process references its original temp path. This protects detached descendants that replace their
environment and drop the session token. Argument references conservatively retain files too;
they never grant authority to signal the matching process.
Absence of those strings alone cannot prove storage abandoned. On macOS the guard also reads bounded
`lsof` process/file fields; on Linux it reads same-account `/proc` cwd and file-descriptor links.
Both the original temp path and any moved claim payload path veto reclamation while a process holds
a working directory or open file there. An empty/unusable process census is unavailable monitoring
evidence, and denied, malformed, truncated, or incomplete file evidence retains storage.
On Linux, a descriptor that closes during inspection is checked with link and directory metadata.
Reopening the descriptor directory can recreate the scanner's own closed slot and cannot prove
that it remains open. A present slot or unavailable directory still retains storage.
After a Linux `ENOENT` inspection failure, fresh complete status may prove file release only for
a zombie whose PID and thread-group ID match the inspected PID, whose four UIDs match the guard,
and whose thread count is exactly one. A zombie leader with other threads remains uncertain.
This evidence must arrive within the existing proof deadline and never releases PID ownership
or signaling fences. Denied inspection and unavailable or malformed status still retain storage,
with one exception: a denied process whose `/proc` start time strictly precedes the supervisor
that created the storage is excused. A live supervisor's start is read from `/proc`; recovery of
an exited or crashed run, including a moved claim, compares against the `/proc` start ticks that
supervisor recorded in its ownership record at creation. Ticks count from boot, so a record from an
earlier boot can only excuse processes that cannot descend from it. A record without start ticks
excuses nothing. Its start time proves only that the process inherited no working directory or
descriptor from the run, not that it never opens the storage path later; an older same-account
process explicitly handed that path is, like an elevated descendant, outside this proof.
On macOS, an unreaped same-UID process positively sampled in zombie state has already released
its file table; this exception never releases process-identity or signaling fences.
File inspection checks same-UID process coverage again after reading files, so a process born
during inspection cannot disappear from the proof. On Linux, a newly listed live same-UID process
permits one complete replacement inspection of the full fresh process list, within at most two
observations. On macOS, `lsof` races the processes it reads: a descriptor that closes between field
reads leaves an otherwise valid catalog missing only its type; a same-UID process `lsof` listed
can refuse inspection once it execs a set-user-ID binary such as the `ps` every concurrent guard
runs, and a refused process found exited or under another UID right after the catalog is outside
this census, so the catalog is discarded for a fresh observation without a stable reason, while a
refused process still same-UID and alive keeps the stable denied-inspection reason; and a live same-UID process,
whether newborn or already listed, can be absent from a whole-account catalog. Other work on a busy
host keeps starting such processes, so a fresh whole catalog may never be complete. A missed
process found gone after the observation's closing process list was taken, whether listed there
and gone at its first liveness check, or found alive then and gone before its state sample or by
its scoped read, never contributes to proof of release: it may have forked a storage user after
that list, so the census takes a fresh whole observation, whose lists include any heir. An
observation with such an exited process spends no scoped read. A missed process listed only in the
opening list and gone at its first liveness check exited before the closing list, which therefore
holds any child it forked, so it needs no fresh observation. A same-UID zombie needs no coverage,
since XNU closes its file table first, but it may have forked before it became a zombie, so an
observation with one still takes the closing parent list below. An omitted process with another or
unsampled UID retains storage at once. Every other omitted process, in any sampled state including
`ps`'s undetermined `?`, is read directly in the same observation with a PID-scoped, same-UID
`lsof`: a storage path there is a live use; an exit status other than 0 or 1, unusable output or
a process that was not requested retains storage at once; a refused inspection leaves the process
uncovered, keeping the stable denied-inspection reason unless the refused process exited or left
the account; a catalog missing only a descriptor type, or one that does not list a missed process,
leaves it uncovered. A missed
process read clean, or a skipped zombie, may already have handed storage to a new process, so
before such an observation can prove release the census takes one closing same-UID process list
with parents. A process absent from the observation's earlier lists whose parent is a missed
process, including a zombie, another such newcomer, or launchd sends the census to a fresh whole
observation; newcomers with other parents, and every other account's processes, are ignored so
the census converges while other work starts processes. A process already listed and
inspected that opens storage, or starts a storage user, afterwards remains outside this sampled
proof. Coverage counts only within one observation and is never pooled across catalogs. An
observation left uncovered, or a catalog missing a descriptor type, is discarded for a wholly
fresh catalog and process list until one is covered or the five-second proof deadline expires;
expiry retains storage with the last omission as its reason.
Only wholly complete replacement evidence permits deletion; another uncovered process, ambiguous
identity, malformed catalog, denied inspection or unavailable evidence retains storage. Processes created after the final proof remain outside
that observation; this is conservative sampled evidence, not a guarantee of continuous isolation.

### Platforms

Other Unix platforms without these file inspection APIs retain storage when proof is unavailable.

Automatic Unix reclamation covers the guard's own UID and requires private `0700` owned storage.
Observed owned identities with another or uncertain UID retain storage. Privilege-changing or
elevated descendants are outside this automatic proof: unrelated other-account processes cannot
be inspected reliably without additional authority. No file-use match grants signal authority.

Windows normal cleanup uses its tracked-tree proof; detached, reparented descendants
that drop the session token while retaining temp paths remain outside that platform's detection.
Windows cannot establish a complete command/environment/file-use census after supervisor death, so crashed
spawned runs there retain their storage for explicit inspection.

### Disk reserve

The guard samples available disk space on the system volume (`/`, or the SystemRoot drive on Windows)
without walking its directory tree, because filling that volume freezes the machine; other volumes
carry no reserve. It requires a 5 GiB free reserve at admission and throughout execution. Set
`--disk-reserve-mib <positive-integer>` or `SOURDAW_GUARD_DISK_RESERVE_MIB` to configure it; nested
guards inherit the chosen reserve. Supply the desired override again on `--recover`. Disk pressure
during a run stops the process tree with the existing `pressure` failure receipt and a disk-specific
diagnostic. Pressure at admission is a plain refusal with a non-zero exit and no receipt, since
nothing ran; its message carries the cleanup guidance (delete only definite regenerable caches and agent junk, never
anything a running process holds, report what was freed), which AGENTS.md deliberately omits.
Unavailable or invalid disk sampling fails closed with `monitor`. Cleanup uncertainty never turns a
stopped run into success.

### Explicit recovery proofs

A stopped `pnpm dev` command cannot prove recovery by exiting zero on its own. Supply an explicit
finite proof after `--`, for example `pnpm guard --recover --profile broad -- pnpm test:e2e
tests/e2e/launchFlows.spec.ts`. The guard runs that proof instead of replaying the server, from the
receipt's canonical in-lane directory and under the receipt's profile unless `--profile` overrides
it, as in that example; the memory budget resolves
against the proof command itself, so a `pnpm test:e2e` proof runs under its measured budget unless
`--max-rss-mib` overrides it. The proof is refused outright — exit 1 before anything spawns, leaving
the receipt stopped — while the recorded origin already answers: the proof's own server cannot take
an occupied port, so the run could only exercise the occupying server, which proves nothing about
this checkout's recovery. Stop the occupying server and retry. The proof child receives the recorded
port as `SOURDAW_E2E_PORT` and a
freshly issued per-run token as `SOURDAW_E2E_RUN_TOKEN` — no proof file the command tree could
fabricate, because the token only counts when a server stamps it, and the guard verifies the server
directly. While the proof runs, the guard itself polls the recorded loopback origin and requires a
response carrying this checkout's e2e marker AND this run's token before it clears the unchanged
original receipt; the token binds the observation to the run, so a leftover e2e server that binds
after the unserved-origin check stamps the checkout root but no (or a stale) token and cannot
satisfy the watch. What the guard can prove is that a server this proof started answered at the
recorded origin; what it cannot prove is that the browser suite exercised the app — the proof's
own exit code covers that. The guard still owns
resource enforcement and process-tree cleanup. An unrelated command's zero exit, an unmarked or
foreign server at the recorded origin, a failed proof, signal, timeout, resource stop, cleanup
leak, or concurrently replaced receipt preserves the stop. Explicit proofs require a recorded
`pnpm dev`, `pnpm run dev`, or literal `node scripts/e2eDevServer.ts PORT` receipt. The node launcher
requires the lane root as its recorded cwd, a canonical script path belonging to that lane, and
exactly one explicit decimal port from 1 through 65535; missing ports never use the current
environment. Other scripts, including `dev:no-hmr`, and extra node arguments are ineligible.
Explicit proofs cannot be combined with lint-target replacement; ordinary `--recover` replay is
unchanged.

### Corrected test-filter recovery

When a stop's recorded `pnpm test:run` command used a test-name filter that selects no executable
tests at the current lane head, rerun the failed run with a corrected filter:

```sh
pnpm guard --recover --replace-test-filter '<corrected filter>'
```

Run it from the lane whose receipt was recorded, or invoke the updated checkout's
`scripts/resourceGuard.ts` by absolute path with `node` while keeping that lane as the working
directory. The flag is valid only with `--recover`, may appear once, and cannot be combined with
`--replace-lint-target` or an explicit proof after `--`. No `--clear-receipt` option exists.

An eligible receipt is active, records `command: 'pnpm'` and `args[0]: 'test:run'`, has at least one
positional test target, and contains exactly one test-name filter in one of the forms `-t <value>`,
`--testNamePattern <value>`, or `--testNamePattern=<value>`. It must contain no other recorded flags
and no `--`; `-t=<value>` and other forms are refused. Recorded targets and the recorded filter must
be non-empty, must not start with `-`, and must contain no control characters. The corrected value is
the single flag argument: it must be non-empty, differ from the recorded value, not start with `-`,
and contain no control characters. The route replaces only that recorded filter value in a copy of
the recorded args; command, positional targets and recorded cwd remain the receipt's, and the
profile remains the recorded profile unless `--profile` explicitly overrides it. The receipt's
`lane` and `branch` must equal the detected lane's `laneName` and `branch`, and the recorded cwd
must pass the existing canonical and `--original-cwd` validation before anything spawns.

Before running the corrected command, the guard runs Vitest's own collection from the lane/package
root that `pnpm test:run` executes Vitest in, through the same guarded admission and the receipt's
profile and budget (`--max-rss-mib` overrides, otherwise the receipt's budget), with the recovery
timeout, disk reserve and output settings:

```sh
pnpm exec vitest list <recorded positional targets...> -t <recorded filter> --no-staticParse --json=<private temp file>
```

The corrected `pnpm test:run` command still runs from the receipt's recorded cwd and under its
recorded profile unless `--profile` overrides it.

`--no-staticParse` makes the proof use Vitest's runtime collection so dynamically generated tests
are not missed by an AST approximation; `-t` applies the same test-name selection semantics as
`vitest run`. Vitest's JSON array lists selected executable tests and omits tests whose state is
skipped, so the proof establishes that the recorded filter selects zero executable tests for the
recorded targets at the current head. A filter that matches only an explicitly skipped test can
legitimately yield an empty array; the guard does not claim the pattern matched no declared titles.
Any non-zero exit, guard failure, timeout, RSS stop, missing, malformed or wrong-shape JSON, or
non-empty array refuses immediately: a recorded filter that still selects even one executable test
is refused even when the corrected filter would pass, and the corrected command is not run. Failed,
timed-out or zero-test evidence never clears the receipt.

Only after an empty array and a fresh lane re-detection matching the start `primaryRoot`,
`laneName`, `branch`, `worktreePath` and `headSha` does the guard run the corrected `pnpm test:run
...` through the existing guarded recovery path. The `pnpm test:run` zero-test wrapper exits
non-zero unless real assertions execute, so a clean corrected exit proves the corrected filter
selected and executed at least one real test that passed. Any corrected exit failure, zero-test
exit, signal or guard stop preserves the guard-failure receipt and does not clear it. A preserved
receipt older than the current head does not block ordinary guarded verification at that head;
normal verification and admission rules are unchanged. After a clean corrected exit the guard
re-detects the lane again and requires the same identity and head before clearing; if the lane or
head moved, or the lane is no longer detected, it emits the guarded result, reports that the
corrected evidence is not at the current lane head, and returns 1 without clearing.

Clearing uses only the existing `clearGuardFailureReceiptIfUnchanged` snapshot and atomic route. A
receipt replaced concurrently is preserved by its existing mismatch path. This route never rewrites
a failed receipt with a new reason or head: every refusal, proof failure, corrected failure, guard
failure, stale-head or identity result and concurrent replacement leaves the original receipt
byte-identical, or leaves the newer receipt in place. Guard-failure diagnostics are still emitted.
It is not a blanket clear or delete route, and it does not allow failed or zero-test evidence to
clear; no `--clear-receipt` option is accepted.

Other refusals include no active receipt, malformed receipt JSON, a missing or unreadable recorded
cwd, a cwd outside the lane, a missing cwd without `--original-cwd`, wrong receipt lane or branch,
non-`pnpm test:run` receipts, missing, zero or multiple recorded filters, a missing or invalid
recorded filter value, unsupported recorded flags, `--replace-test-filter` without `--recover` or
repeated, invalid corrected values (empty, equal to recorded, flag-like, or containing control
characters), and ambiguous multiple orphaned receipt claims. Audit logs record the
recorded-to-corrected filter change, the guarded selection proof command, the zero selected
executable test count at the current head, and the verified current lane head before clearing; the
private JSON contents are never printed. Ordinary `--recover` replay, exact-match discharge,
baseline-aware lint discharge and explicit dev proofs are unchanged.

### Hosted Linux unit shards

Hosted Linux unit shards prepare a fresh unprivileged account before installing dependencies.
A complete process census must show its numeric UID unused. The runner checkout stays unchanged.
An independent mirror transport preserves its actual checked-out HEAD, complete history and refs
in a fresh physical `0700` execution root under `/var/tmp`; shared objects and alternates are refused.
Setup changes ownership only of opened physical directories inside this fresh root, preserving
source files and external store inodes. The unit pnpm action installs its complete tool closure into
an independent job directory under `/var/tmp`, without granting access to runner HOME or caches.
The bootstrap uses `npm ci --ignore-scripts` against its reviewed official-registry lock. Its bundled
`get-pnpm` downloader verifies the exact selected wrapper and native platform package signatures
with pinned npm keys and verifies both tarball checksums before extraction. Setup checks the physical
native executable's platform and architecture, then executes that file directly for its version before
exporting PATH. Windows uses `pnpm.exe` directly. No lifecycle scripts, shell launchers, user config,
or global package-manager installation participate in this trust path.
Install and unit verification run through `setpriv` with cleared groups and capabilities,
`no_new_privs`, an explicit environment, and private `0700` HOME, store and temporary directories.
Before importing checkout source, stdlib admission validates all four UID/GID fields, source search/read
access, and read/execute access to Node and the complete bounded pnpm closure. Escaping tool symlinks
and unavailable access fail. Runtime admission repeats identity and private storage checks before pnpm; unavailable
tools or authority fail the job. The account uses its own frozen-install store.

Before each nightly unit shard starts parallel workers, the admitted helper runs the whole
`scripts/__tests__/resourceGuardStorage.spec.ts`, `scripts/__tests__/resourceGuard.spec.ts`, and
`scripts/__tests__/resourceGuardShowOutput.spec.ts` sequentially through the zero-assertion wrapper,
with one worker for each command. These real guard callers share conservative complete same-UID
file-use proof: unrelated concurrent process transitions can make a later cleanup sample unavailable.
Each command must finish successfully before the next starts. Failed or unavailable guard verification
blocks the remaining commands and parallel shard with the original failure status. After success,
the shard excludes exactly those three already-run files and keeps its normal worker setting.
Each other selected specification runs in exactly one shard.

No hosted Linux route runs those three files as the runner account. That account holds same-UID
processes the guard cannot fully inspect, so the guard correctly retains the storage it creates
there and each cleanup case reports a leak. The nightly unit shards are the only hosted Linux unit
route and use this fresh-account helper. To exercise the Darwin-only `lsof` and file-use census
cases directly, Nightly's `guard-storage-macos` runs the whole `scripts/__tests__/resourceGuardStorage.spec.ts`
on `macos-latest` with `VITEST_MAX_WORKERS: 1`; pull-request validation does not run it. The review
tooling script suite excludes the three files: guard sources are not review tooling, so a head that
changes them takes the broad profile, and Nightly runs its isolated unit shards.

Before install or Vitest concurrency, mandatory native verification starts a nondumpable same-UID
Python consumer with cwd and an open file in owned storage. It requires denied cwd inspection and
actual storage retention, then kills and reaps the consumer and requires reclamation. Missing Python
or uncertain cleanup fails preparation. This negative proof runs before workers because a denied
same-account process conservatively blocks the cleanup of every guard whose supervisor started
before it. Hosted account setup,
tool traversal and checkout post-step compatibility require current-head Linux evidence; a local
macOS port-controlled check cannot establish that acceptance.

### Old lanes

Existing running commands and old lane copies keep their original guard. After this change lands,
their next verification must invoke the updated guard, or merge the fix into the owned lane when
needed. Do not rewrite or clean another lane to upgrade it.
To use an approved updated checkout without changing the stopped lane, invoke that checkout's
`scripts/resourceGuard.ts` by absolute path with `node`, keeping the stopped lane as the working
directory and passing `--recover -- <finite-proof-command>`; lane detection, dependency preflight,
recorded cwd and receipt ownership still come from the stopped lane.

## CI and nightly test infrastructure

### Required PR lint scope

The lint job reads the plan for the tested GitHub merge commit and re-verifies it against the
checked-out commit. A focused plan carries its checkout, the source diff evidence it was derived
from, the canonical change records, and the selected files or declared skips. Changed and added
lint-target files are selected for linting; deletions need no lint, and an edit does not need to
be isolated to a function body. Selection is not a claim that an engine linted a file: only files
a lint engine actually targets are guaranteed to be linted when modified. Skips are valid only
for deleted files or declared non-lint targets.

The predicate marks a lint rule, configuration or baseline change as the only ordinary full-lint
exception. The configuration categories include type-resolution, Oxlint, ESLint and Prettier
configuration, their formatting and ignore inputs, repository ignore files, suppression, size
and quality baselines, and the lint rule and target sources; the predicate classifies by
category rather than by an exhaustive inventory. Such a change requires an explicit full lint
whose result decides the check. The runner independently applies the same classification to
verified diff evidence, so a focused plan that hides one of these changes still runs full lint.

The runner recomputes the expected files and skips from the diff evidence and refuses any plan
that differs from it, targets another checkout, or is malformed or unverifiable; the job then
runs full lint. Changed and added regular files under the lint roots with a known
Oxlint-lintable extension are selected regardless of Oxlint and ESLint ignore configuration; the
engines decide what to ignore. A changed source file every engine ignores, such as the generated
route tree or wasm/vendor declarations, is still selected and passed, and if no engine processes
it the check still passes. Ignore configuration is deliberately not modelled, so some ignored
files are selected conservatively. A lint configuration change remains the explicit full-lint
exception. Nightly owns full lint.

### Nightly unit coverage shard sequencing

The isolated coverage child computes shard assignments from the collected Vitest specs. It
requires exactly one copy of `src/modules/AiRuntime/__tests__/agentSystemAcceptance.spec.ts` and
reserves its measured cost on the final shard. It places the other measured expensive specs from longest
to shortest on the lightest shard. The remaining specs start in equal path-hash ranges. Each shard
keeps the portion of its range that fits its estimated capacity, and the excess fills the other
shards. Every collected project occurrence keeps its own specification. Vitest still orders the
selected files for dispatch. Nightly coverage shards reuse this measured balanced 8-shard sequencer,
the measured PR 8-shard layout, selected by the shard env `SOURDAW_PR_UNIT_COVERAGE_SHARD`; 22–31
minutes per shard were observed.

### Coverage-shard delta proof

The isolated coverage-shard runner checks the copied tested commit against its first parent.
On a two-parent integration checkout, a clean delta consisting entirely of modified collected
unit specs is admitted when the lint plan confirms the clean two-parent delta is exactly those
modified specs. Selection and sharding are unchanged, and every assigned specification still
runs once. The sequencer moves the affected specs ahead within their assigned shard, retaining
Vitest's order within each group. It enables Vitest's native bail in that shard so a test failure
stops queued work and returns a failing status. The other worker may complete ordinary files
while an affected file is running. A normal Nightly single-parent main commit, ambiguous
provenance, mixed changes, uncollected targets, and shards without affected specs take the
normal full dispatch. A passing shard produces its full Istanbul report. Static import edges
alone cannot justify dropping green-run specs that read files, expand globs, or invoke tools.
Narrowing successful runs would require proven dependency evidence for those inputs and an
independent full coverage check.

### Refresh measured spec durations

Refresh `scripts/prUnitTestDurations.ts` from successful full coverage runs on the hosted
Linux runners. Use per-file Vitest durations from the parallel coverage invocation in each
`Run shard` log. Take the median across runs and retain specs present in every source run with
at least 15 seconds of median test time, rounded to the nearest second. The sequencer also budgets
1.8 seconds of equivalent work per file for transforms, imports, environment and setup. This
estimate comes from the non-test share of the parallel Vitest duration per file, converted using
the ratio of test wall time to reported test time. Keep the isolated serial preflight outside
these estimates and compare any refresh against separate full runs.

### Coverage base and Istanbul omission proof

In main-commit mode the aggregate requires the checkout to equal `GITHUB_SHA`, derives the base
from the tested commit's first parent and records the tested revision as `head`; it reads no base or
head environment. The diff uses the tested commit and its first parent, so reported lines match the
tested tree even when the base advances. A change without executable lines has an explicit zero-line
result. If Istanbul omits a file, the gate verifies that its tested Git blob has no
Istanbul-instrumentable body. It permits an empty body, static import and export declarations,
and empty undecorated classes without a base class. A missing executable file or shard fails the
check.

### Nightly ownership and report dependencies

The nightly owns the full E2E matrix, Browser AI hardware admission, platform and desktop proofs
including the macOS native addon parity proof, full-history secret scan and security analysis. The
`native-parity` job builds the addon, requires the artifact the parity specs probe for, and runs the
addon parity specs; pull-request validation does not carry it. Production deployment waits on its
web-artifact legs. The nightly failure report observes every nightly leg, including `native-parity`,
without that proof blocking deploy. The Nightly unit-coverage aggregate is required by `deploy-web`
and `nightly-report`; a failure or skip blocks both.

### Render-invariance suite

The native render-invariance suite is nightly-only. Its cases live in
`crates/sourdaw-native/src/commands/graph/tests/render_invariance.rs`, are `#[ignore]`d and are
named `render_invariance_*`. Pull-request CI does not run the native crate matrix; Nightly's
`native-macos` leg runs them in its `Native render invariance` step:
`cargo test --package sourdaw-native --features napi-addon render_invariance -- --ignored`.
They prove that a rich graph prints bit-identically twice and at a spread of block sizes up to
the live callback ceiling, that a latent built-in's real delay is the latency it declares (plus
any smear its source documents as deliberately undeclared), and that tone
level, pitch and musical time agree across sample rates. Stamped built-in device-parameter writes
are not yet in the block-size case: they land at the head of the block that reaches them, so they
join it once they land on their own frame.

### Nightly parity with PR validation

Nightly owns the whole-repository checks, with the same commands: dependency boundaries, native
crate and audio jobs, guard storage census, release and installer proofs, and whole-repository
static proofs including full Prettier, release proof and agent delivery scripts. Pull-request
validation no longer duplicates them. A scheduled checkout's `origin/main` equals `HEAD`, so an
`origin/main` merge base would compare `HEAD` with itself.
The native transport mutation sensitivity proof runs in the `native-macos` job. The
scheduled train has no pull-request base, so the proof runs against the exact clean `GITHUB_SHA`
checkout on every run rather than being scoped to changed source. It applies production mutations
to the transport source, requires each mutation's owning cases to fail, restores that source after
every mutation, requires the baseline and restored originals to pass, and uploads its evidence for
the run. It also checks the already-warm graph and job-private target before mutating the source.

Nightly static's `Resolve the Nightly size baseline base` step keeps the `origin/main` merge base
whenever it is a real base, so a workflow dispatch of a branch compares the whole dispatch diff
against `origin/main`; only when that merge base equals `HEAD` does it fall back to the
immediately prior main revision (the first parent, `HEAD^1`). It verifies the chosen base is a
strict ancestor of `HEAD` and passes it as `SOURDAW_SIZE_BASELINE_BASE`. The size-baseline,
quality-budget and native-exception comparisons all use that explicit base. The native jobs and
`guard-storage-macos` join `nightly-report` needs but never `deploy-web` needs, because they
validate the desktop shell and guard tooling rather than the web artifact.

### Pull-request-only checks

The pull-request-only checks stay PR-only because they judge the pull request's base, head or
payload: `dependency-review`, the PR diff secret scan (`pr-secrets`), and the PR
scope/decide/validation-gate path. Moving them to Nightly would judge the wrong revision or
payload.
