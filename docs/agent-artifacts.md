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
