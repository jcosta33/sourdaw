# Delivery commands

Check the [protected primary package route](../SKILL.md#protected-primary-package-route) for working directories.

| Need                                                        | Command                                                                                                                                                                                                                          |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Open a lane                                                 | `pnpm lane:open [issue] [slug] --type <type> --model <model> [--stack-on <absolute-parent-lane>]`                                                                                                                                |
| Claim the lane's issue                                      | `pnpm issue:claim <issue>`                                                                                                                                                                                                       |
| Sync a dependent lane                                       | `pnpm lane:sync-parent --lane <absolute-child-lane>`                                                                                                                                                                             |
| Push; open or update the PR                                 | `pnpm lane:publish <issue \| --lane <absolute-path>> [--relates] [--title "<conventional-subject>"] [--summary "<text>"] [--test "<instructions>"] [--model <model>] [--milestone <title>] [--project <title>] [--label <name>]` |
| Adopt a released PR into a new lane                         | `pnpm lane:publish --adopt-pr <pr> --expected-head <full-lowercase-sha> --model <model>`                                                                                                                                         |
| Write the review bundle                                     | `pnpm review:prepare <pr>`                                                                                                                                                                                                       |
| Post `review.json`                                          | `pnpm review:publish <pr>`                                                                                                                                                                                                       |
| Post final `acceptance.json` (legacy pre-policy heads only) | `pnpm review:accept <pr>`                                                                                                                                                                                                        |
| Record a repair, leave open                                 | `pnpm review:repair <pr> --thread <thread-id> --head <full-sha> --commit <full-sha> --summary "<one line>" [--evidence <path-to-json>]`                                                                                          |
| Confirm repairs, resolve                                    | `pnpm review:confirm <pr> --head <full-sha>`                                                                                                                                                                                     |
| Rebuild rounds; shadow-compare                              | `pnpm review:reconstruct <pr>`                                                                                                                                                                                                   |
| Squash-merge                                                | `pnpm deliver <pr>`                                                                                                                                                                                                              |
| Recover a crashed delivery                                  | `pnpm deliver --recover-lock <pr> --owner <oid>`                                                                                                                                                                                 |
| Recover a wedged review post                                | `pnpm review:publish:recover <pr> --owner <oid> [--attest-absent]`                                                                                                                                                               |
| Remove a dead owner's tracker mutation lease                | `pnpm issue:reconcile --recover-lease <token>`                                                                                                                                                                                   |
| Reconcile a tracker issue at delivery                       | `pnpm issue:reconcile <issue> --expected-body-sha256 <64-hex> (--edits-file <json> \| --superseded-by <issue>)`                                                                                                                  |
| Close a superseded PR                                       | `pnpm pr:supersede <old> --head <old-sha> --replacement <merged> [--superseded-parent <closed-unmerged-parent> [--parent-replacement <merged-parent-replacement>]] --lineage <path-to-json>`                                     |
| Retire an obsolete PR with confirmed repairs                | `pnpm pr:retire <pr> --head <head-sha> --record <path-to-json>`                                                                                                                                                                  |
| Prune spent remote branches                                 | `pnpm branch:prune [--apply] [--limit <n>] [--branch <name>]...`                                                                                                                                                                 |
| Retry/discover pending post-merge cleanup                   | `pnpm lane:cleanup [--status]`                                                                                                                                                                                                   |
| Install/refresh macOS cleanup job                           | `pnpm lane:cleanup:install`                                                                                                                                                                                                      |
| Remove a spent lane                                         | `pnpm lane:remove <path>`                                                                                                                                                                                                        |
| Strand an abandoned lane                                    | `pnpm lane:strand <path> --reason "<text>"`                                                                                                                                                                                      |
| Prune lane artifacts                                        | `pnpm lane:prune <path> \| --all \| --stale-days <days>`                                                                                                                                                                         |
| Restamp author identity on lanes                            | `pnpm lane:identity`                                                                                                                                                                                                             |
| Post the reviewer's non-required shadow status              | `pnpm review:shadow-status <pr> --head <full-sha>`                                                                                                                                                                               |
| Plan, or with `--apply` make, the trusted ruleset change    | `pnpm ruleset:harden [--apply]`                                                                                                                                                                                                  |

`pnpm review:resolve --help` explains its retirement. Valid invocations refuse before authentication
or GitHub access. [Thread resolution](repair-and-lock-recovery.md#thread-resolution)

## Local delivery role CLI

From a checkout of this repository, run `pnpm delivery:<role> <action> --store "$STORE" --actor "$ACTOR" --input '<JSON>'`.
Choose an absolute private store outside all registered worktrees on the checkout's volume. Use the
actual session ID for the caller attestation and keep credentials and transcripts out of inputs.
The CLI treats actor IDs as self-reported.
For `resume`, pass store and actor without the JSON option.

| Role    | Actions                                                                                                                                                                                                                                                                                                                  |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Manager | `init` one project with `projectId`. Use `resume` to read it. Use `register` for a slice's `sliceId`, `lead`, `worker`, `coder`, `lane`, `branch`, `priority`, `budget` and optional `dependencies`. Use `prioritize` with `sliceId`, `priority` and `budget`, and `attach-pr` with `sliceId` and positive integer `pr`. |
| Lead    | `resume` assigned summaries and use `handoff` for adjacent roles.                                                                                                                                                                                                                                                        |
| Worker  | `standalone` accepts `projectId`, `sliceId`, `lane`, `branch` and `coder`. Use `resume`, `handoff`, `reserve`, `review-diff`, `signoff`, `blind`, `record-dispatch` and `complete` for the owned slice.                                                                                                                  |
| Coder   | `resume` the assigned lane and brief, then send outcomes through `handoff`.                                                                                                                                                                                                                                              |

Keep lane ownership on the native `pnpm lane:open` route. Standalone resume uses the stored assignment.
Omitted or matching assignment fields preserve the original assignment. An explicit conflicting lane,
branch or coder fails. A handoff carries `sliceId`, `id`, `to`, `request`, `decisions`, `evidence`
and `risks`. Worker-to-coder briefs also require `files`,
`symbols`, `patterns`, `invariants` and `validation`. Reserve a coder ticket with `sliceId`
and its `handoffId`. To mark local work complete, pass `sliceId`, `decision` and `evidence` to
`complete`. PR delivery uses the protected-primary route.

Pass `sliceId` to `review-diff` and read the full patch before signing. Pass `sliceId`, its exact `baseSha`,
`headSha` and `digest`, `reviewedFullDiff:true`, and decisive `evidence` to `signoff`.
A `blind` reservation takes `sliceId`, `headSha`, `stance` and `bundle`. For a slice bound to a
pull request, use its canonical protected review bundle with matching head and merge base. Apply
the review rules in the governing base and the [protected-primary commands](../SKILL.md#protected-primary-package-route).

Launch only on a first `granted:true` result. With `record-dispatch`, record `sliceId`, ticket `id`,
`outcome:"session"`, `sessionId` and actual `model`. Use `outcome:"handoff-only"` for an explicit
fallback without a live session. A pending ticket with an uncertain launch requires runtime
reconciliation before any further dispatch.
