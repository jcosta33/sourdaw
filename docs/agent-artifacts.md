# Agent artifacts

Keep ordinary check output in the owned lane or the artifact workspace. Keep
drafts, one-off probes, scratch clones and checkouts, their dependency installs,
and unpublished or sensitive scratch material in the artifact workspace. Never
file those artifacts. The [guarded project install](06-testing.md#9-running-tests)
belongs in the author lane. Trusted review bundles and caller documents stay in
the protected primary under `.agents/review-bundles/`.

## Locate the workspace

Use `<root>/.agents/artifacts/sourdaw/` outside every checkout on the primary
checkout's drive. From the primary, print that drive's mount point.

```sh
df -P . | awk 'NR==2{match($0, /[0-9]+% +/); print substr($0, RSTART + RLENGTH)}'
```

Read everything after the capacity column and quote the result when using it.
Filesystem names and mount points can contain spaces.

- If the primary checkout itself is the mount point, ask the owner for a directory
  on that drive outside the checkout.
- Run the same command from your home directory. When the mount points match,
  use your home directory as `<root>`.
- Otherwise use the primary's mount point. Never fall back to another drive,
  including `~/.agents/artifacts` on a different drive.

See [checkpoint receipts](../.agents/skills/delivery-orchestration/references/lane-operations.md#checkpoint-receipts)
for failed writes and [tracker rules](../.agents/skills/delivery-orchestration/references/lane-publication.md#issue-filing-and-reconciliation)
for public work records.

## Clean stale scratch

Remove stale scratch with `node scripts/cleanScratch.ts`. It lists what it would
delete and what it skips, and deletes nothing. Add `--apply` to delete. Any other
argument, including a path, is a usage error with exit code 2. No flag or
environment variable changes the roots, name rules or age threshold.

The script touches only direct children of the fixed roots below, and deletes each
eligible child together with its whole tree:

- `/private/tmp`: files or directories whose name starts with `sourdaw-` or `lanes-`.
- `~/.cache/gh`: regular files named `run-log-<number>-<number>.zip`.

`~` is the account's home directory from the account database, not `$HOME`.

An entry is deleted only when all of these hold. Otherwise it is skipped with a
reason.

- The root is a real directory and no component of its path is a symlink.
- The entry is not a symlink and is owned by the current user. Directories are
  eligible only under `/private/tmp`. Regular files are eligible under every root.
- Its name is printable ASCII, because `lsof` escapes any other byte and an open
  handle on such a name would never match.
- Nothing in its tree changed in the last 24 hours. Change time is the newest of
  modification, status-change and creation time, so content extracted with preserved
  old timestamps still counts as new. The walk never follows symlinks, and a read
  error skips the entry.
- It stays on the root's filesystem. A mount point at or below the entry skips it,
  and the walk never reads the mounted volume.
- No `.git` file or directory exists anywhere in its tree. The name is matched in
  any letter case.
- No process holds an open path equal to or under it, from an `lsof` census taken
  during planning and repeated immediately before each removal. On macOS, open paths
  match case-insensitively. The census sees only processes visible to the current
  user. Any non-zero `lsof` exit, a timeout or unreadable output counts as a failed
  census: if the planning census fails, nothing is deleted and `--apply` exits 1;
  if an apply-time census fails, that entry is refused and reported as failed.
- Just before deletion the entry must have a normalized path sitting directly under
  a fixed root and matching that root's name rule, and the root must still resolve
  to itself, with no symlink in its path. The whole tree is rescanned and must still
  pass the filesystem, `.git` and age checks, with the same type and owner, and the
  open-handle census is re-run immediately before removal (failing closed on census
  failure). A deletion that fails, or is refused at this recheck, is reported as
  failed, the run continues, and the run exits 1.

Exit codes: 0 for success or for a dry run, including a dry run whose census failed
(it lists nothing); 1 when the census fails under `--apply` or any deletion fails;
2 for a usage error.

The deny rules in `.claude/settings.json` stay unchanged. That file is the only
authoritative list of them. Claude Code evaluates deny rules before allow rules, so
an allow rule cannot carve an exception out of a deny rule
([permissions](https://code.claude.com/docs/en/permissions)). The script is the
exception instead. Use it rather than rewording a delete to get past the deny rules.
Do not remove skipped entries by any other command. Report them instead.

Residual exposure:

- The census sees only processes visible to the current user, so handles held by
  another user's process are not seen.
- A small userspace TOCTOU window remains between the final rescan plus apply-time
  open-handle census and `rmSync`, in which a mount, new content, or a newly opened
  handle can appear.
- Filesystem-boundary detection (`stats.dev !== rootDev` at top and nested levels)
  is verified with unit tests using stubbed `lstat` device IDs; mounting a real
  disk image via `hdiutil attach` requires mount privileges unavailable in the
  agent sandbox.
- An idle entry older than 24 hours that another agent still wanted can be removed.

The deny rules match command text. They are not a security boundary.

See [ADR 0073](../.agents/decisions/0073-scratch-cleanup-runs-through-an-allowlisted-script.md).
