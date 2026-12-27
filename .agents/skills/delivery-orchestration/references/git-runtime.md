# Git runtime

Lane checkpoints run the `git` resolved by the lane-launching process. A
checkpoint failure that leaves sources and indexes intact is not permission to
recover objects and continue as if the tool had been repaired.

## Required repair

The selected runtime must carry the reviewed loose-object creation repair. When
creating a temporary loose-object file fails with `ENOENT` for an absent fanout,
Git recreates the fanout and retries within a shared bounded limit. The limit
covers temporary-file creation and shared-permission adjustment; other errors
are preserved, the temporary-file template is reset before each attempt, and
the repair does not turn an unrelated failure into a retry.

The repair is ported to and reviewed against the installed Git line. Do not
downgrade a newer installed Git merely to obtain a repair from an older local
build. At this decision the installed line was Git 2.98.0; the approved path was
a reviewed port to that line, not selecting the older build. A version string
or a binary checksum alone does not establish the repair; verify the behavior
described below.

This repository does not select a repaired runtime. Activation is pending owner
authority, a quiet window, and normal shared-writer verification. Keep the
owning issue open until those steps finish.

## Activation

Selection is a user-level PATH or launcher change, not a repository or
shared-store change. It requires explicit owner authority and a quiet window
with no shared Git operations, lane checkpoints, or maintenance in flight.

Before changing anything, record the previously resolved Git executable,
`git --version`, `git --exec-path`, and the candidate runtime's executable,
version, and checksum. Prefer a reversible PATH-precedence selection over
overwriting a package-manager binary. Change only the user or launcher
resolution needed for the shared checkout; do not edit the repair into the
repository, rewrite history, or alter indexes or objects.

The trusted launcher resolves its Git executable when it starts. After
selecting the runtime, refresh or restart the lane-launching processes and
verify the launcher's resolved Git path. An already-running process that
started with the previous resolution is not evidence that the new runtime is
active.

## Private verification

Verify a candidate only in fresh private bare repositories outside the
checkout. If the candidate exposes the local loose-object creation test hook,
make the hook run native `git prune-packed` against that private repository
immediately after Git creates the empty fanout:

- A one-time removal must still create the object, and the blob must read back
  byte for byte.
- Repeated removal must fail with exit status 128 and stop at the shared bound
  of three recreation attempts.
- Permission, symlink-loop, and non-directory fanout errors must retain their
  failures and must not enter the recreation retry.

Never run the test hook, `prune-packed`, or other maintenance against the
shared object store to verify a candidate. Those operations remove empty
fanouts and can race normal writers.

## Post-activation verification

After the authorized activation and launcher refresh, exercise a normal staging
or checkpoint operation in an owned lane. The operation must succeed, its
checkpoint receipt must record success, the new object must read back, and the
expected source, index, and HEAD state must remain coherent. No manual object
recovery may be part of this verification.

## Rollback

Roll back if the candidate lacks the repaired behavior, private verification
fails, a normal shared-writer operation fails in a way attributable to the
selection, or unrelated Git behavior changes. Restore the previous PATH or
launcher resolution, remove the new selection, refresh the launchers, and
confirm the previous executable, version, and exec path.

Preserve failed receipts, stderr, and selection records. Do not rerun an
unchanged failed shared write for green. Do not run `gc`, `prune`, `repack`,
`reset`, or clean operations, and do not delete or rewrite objects, indexes, or
history as part of selection or rollback.

## Evidence boundary

The controlled maintenance race demonstrates a current mechanism in which a
maintenance actor removes a newly created empty fanout before Git opens its
temporary object. It does not identify the October actor, prove persistent
pathname state, or establish physical damage, so it does not justify a
hardware-failure diagnosis. Availability-only object imports are not the causal
repair.
