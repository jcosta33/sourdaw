# Launcher trust boundary

Trusted GitHub-write commands execute code pinned to GitHub's `main`, never lane files. The commands
that must run through the protected primary checkout's package route are listed once, in the
[protected primary package route](../SKILL.md#protected-primary-package-route). The author-token
commands `branch:prune` and `release:cut` are among them. Each role loads only its own credential.
Lanes predating the launcher or trailing `main` can publish and deliver without first merging.

## Identities and permissions

- Manual `gh` writes are limited to operator corrections of an issue's state, labels, milestone,
  project membership or sub-issue links and backfilling a PR's labels or milestone when it
  predates the publisher's metadata assertion.
- Only the designated script role loads its gitignored `.env.sourdaw-author` or
  `.env.sourdaw-reviewer` from the primary root, the parent of `git rev-parse --git-common-dir`.
  Authenticate App roles by immutable actor node IDs in `scripts/githubAppIdentity.ts`.
  Mutable slugs and logins are display only. Never load the other role's credentials or commit
  credentials. `deliver` never mints the reviewer.
- The verified `jcosta33` credential serves the trusted ruleset change, `issue:claim` tracker
  claim, `issue:release` claim release, `issue:migrate-status` status migration, `issue:handback`
  tracker handback, `session-board` project lifecycle writes, and legacy `review:accept` and its
  recovery. The ruleset command selects it on `github.com` and verifies actor type `User` and
  immutable node ID `MDQ6VXNlcjg5NzgyNzA=` in an isolated API session. Never add credentials or grant
  this role to workers. Merge, receipts, and tracker completion retain the author App's identity.
  `session-board` creates, adds to, lists and closes user-level session-board Projects only through
  the verified `jcosta33` user, refuses to run outside the protected primary, and sends no
  issue-status mutation; with issue-status sync on, GitHub may mirror a board Status move, or the
  `Item added to project` workflow result for an added issue, to the native status. It also reads
  the template's or target board's workflows and refuses before any mutation when
  an automatic-intake workflow (`Auto-add sub-issues to project` or `Auto-add to project`) is
  enabled. `lane:publish` reads or writes project membership only for an explicit
  `--project <title>` PR link, through the verified operator credential.

## Measurement branch writes

`deliver` and `branch:prune` are the only commands that write `refs/heads/ledger-measurement/*`, and
only names of exactly `ledger-measurement/<40 hex>/<40 hex>`; any other name refuses before an API
call. `deliver` creates a pair branch only in its ledger-measurement dispatch path, under a separate
author mint of `actions: write` and `contents: write`, with a plain `POST` to `git/refs` at a `main`
commit the fetched `origin/main` contains. It never sends `force` and never `PATCH`es a ref, so an
existing branch at another commit refuses. It deletes a head's pair branches whose runs completed,
when dispatching and after merging, with the ordinary delivery token. `branch:prune` deletes stale
pair branches by compare-and-swap on their listed tip. Because a pair branch points at a commit of
`main`, a run on it executes `main`'s workflow definition, and the workflow refuses any other ref.

## Pinning the commit

The launcher imports only Node builtins, so no repository module is evaluated before its check.
It pins the commit GitHub reports for `main`, read with `git ls-remote` over the explicit public HTTPS
URL. It never pins the local `refs/remotes/origin/main` or the `origin` remote, which any lane can
rewrite. Its `ls-remote` and fetch never read the shared repository's config, because any lane can
plant transport keys there. They run in a fresh bare repository the launcher creates and removes,
with global and system config ignored, so the only config read is the one the launcher writes. That
repository shares the primary's object store, so the fetched objects land where later reads find them.
Git does not re-hash a stored object on read, so a lane can plant forged bytes under a real id. The
launcher therefore hashes every commit, tree and blob it reads for the pinned commit and refuses a
mismatch. It verifies only sha1 repositories. The primary's
tracking ref seeds the fetch only as a negotiation hint, never as the pin. After verification the
launcher sets the tracking ref to the pinned commit. Every failure refuses; there is no offline mode.

## Running the snapshot

The launcher compares its own file with its blob at the pinned commit and refuses on any difference.
It then executes the command's module closure read from that commit, in a temporary snapshot. The only
module resolved outside the snapshot is the `yaml` package, which `deliver` loads lazily from the
primary checkout's `node_modules`. That package is not verified. Executables resolve only from
absolute `PATH` entries; an empty or relative entry is skipped.

## Recovering prerequisites

If the launcher reports `protected primary launcher does not match its pinned origin/main snapshot`,
have the designated protected-primary operator compare the launcher with live GitHub `main`.
Only that operator coordinates a safe fast-forward after checking that tracked, staged and
untracked paths do not conflict. Preserve adoption custody and unrelated primary data. If the
launcher already matches the live pin, no synchronization is needed. An author lane can trail
`main` without merging it just to run protected commands.

`ERR_PNPM_VERIFY_DEPS_BEFORE_RUN` occurs before Node starts. After resolving any launcher
mismatch, inspect the pinned `packageManager` and the tracked manifest and lockfile state.
If dependency metadata is genuinely stale, the designated protected-primary operator uses the
manifest-pinned pnpm for `pnpm install --frozen-lockfile` only under the existing supply-chain
approval and host permissions.
Preserve a refusal and its evidence. Do not bypass approval or use an offline workaround.
Current metadata needs no install.

Confirm the launcher pin, manifest and lockfile state, and package readiness through the
ordinary native command's integrity checks when resuming. Stop if custody or prerequisites
changed unexpectedly. CI owns verification of the change.

## Lane tools without a credential

`lane:resume` runs through the pinned primary launcher and reads GitHub with the verified existing
operator session. Its only durable write is a private create-only local admission receipt; the
tracker lease serializes that observation with native tracker mutations. It never loads an App
credential, restores lane data, mutates Git custody or calls a GitHub mutation. See
[same-owner admission](lane-operations.md#resume-a-missing-unpublished-lane).

`lane:open` and `lane:identity` hold no GitHub credential and run outside the launcher. Each refuses
unless its whole relative-import closure matches `origin/main`. A file with no blob there refuses as
unverifiable. Their reference is the local tracking ref, not the commit GitHub reports. The check runs
after the module graph is evaluated, so it guards behaviour, not import-time side effects.

## Child environments

This isolates lane-controlled files, not operator-running code. The pre-launcher operator environment
is trusted, and same-account processes can read credentials. Snapshot and token-bearing children
discard redirecting overrides: Node loaders and preloads, and Git, GitHub CLI, GitHub Actions, and App
configuration, matched without regard to case. They use the launcher-resolved `git` and `gh`.
Every lane shares the primary checkout's repository config, `info/attributes` and object store,
so a lane can choose the programs and network settings any Git command run there uses: filters,
merge and diff drivers, textconv, `name::` remote helpers, URL rewrites, and URL-scoped or plain
`http.*` keys such as `http.curloptResolve`, `http.sslCAInfo` and `http.proxy`. Their names are
the lane's choice, so no environment override can switch them off. The token is therefore kept
out of every Git command that reads that config. No Git child receives any variable the GitHub CLI
reads a token from (`GH_TOKEN`, `GITHUB_TOKEN` and their enterprise forms, in any case) or its
config directory, and a caller that hands one to a Git child gets the same hook check as a
credential-holding child; Git authenticates only through a credential helper, and the only children
that install one are the network transports (fetch, push, `ls-remote`). Those run through
`withIsolatedGitTransport` in `scripts/isolatedGitTransport.ts`, against a fresh Git directory
whose config the script writes, named with `--git-dir`, whose `objects` links to the repository's
own store so fetched objects land where later reads find them and pushes find what they send.
Automatic gc and maintenance are off there, because they would treat the shared store's objects as
unreachable. The directory starts with the repository's `origin` tracking refs for negotiation and
pruning; afterwards every `origin` tracking ref the fetch changed (updated, created or pruned) equals
what its remote advertised, or is absent when pruned, and a value another writer left on it is never
kept, while a ref the fetch did not change stays as the repository holds it; any other write failure
refuses. A credential-holding Git child refuses to start unless every `--git-dir` it names is, character for
character, a directory a running transport created; the shared repository's own Git directory, a
look-alike temporary directory, and a transport directory after its transport returned all refuse,
and so does a child whose environment sets `GIT_COMMON_DIR`, which would move its config back to
the shared repository. Git also reads config
from the environment and from global options, so such a child's `GIT_*` environment must equal the
sterile authorization environment exactly, keys matched as written (another global or system
config file, `GIT_CONFIG_PARAMETERS`, a further numbered entry, or `GIT_EXEC_PATH` all refuse), and
its global options are an allowlist that excludes `--config-env` and `--exec-path`. A child counts
as credential-holding whenever anything installs a helper: any key case, a URL-scoped
`credential.<url>.helper`, `--config-env`, or environment config. A child is Git when the command
its caller names is `git`, with any `.exe` suffix and in any case, or is exactly the launcher's
trusted Git path, whatever that path's file name.
Working-tree and object commands (status, diff, merge, show) need lane config but no token, and
run in the lane or primary without it.

Token-bearing Git children also override fixed-name config: the hook directory, fsmonitor,
askpass, commit and push signing, and the alternate-refs command fetch negotiation runs for a
planted `objects/info/alternates` store. Config-defined hooks (`hook.<name>.event` with
`hook.<name>.command`) take a lane-chosen name, so a token-bearing Git child refuses to start while
the config it reads defines any `hook.*` key. Transports are an allowlist of `https` and `file`;
`ext::`, `ssh`, and `git` are each refused by their own override. These keep their value as
defence in depth beside the isolated directory. The GitHub CLI holds the token and starts Git
itself, so every token-bearing `gh` child starts in a fresh empty directory that Git cannot climb
out of, with inherited repository routing removed: any Git it runs finds no repository and reads no
repository config. A child is gh when the command its caller names is `gh`, with any `.exe` suffix
and in any case, or is exactly the launcher's trusted gh path, whatever that path's file name. Each
such call therefore names its repository with `--repo` or an explicit API
path. The one exception is the exact checkout repository query (`gh repo view --json nameWithOwner
--jq .nameWithOwner`), which reads remote names in the caller's repository with `git remote -v` and
`git config --get-regexp`; those read config but start no config-selected program. That query
answers from config any lane can write, where `remote.<name>.gh-resolved` overrides the remote URL,
so a command reads it once, asserts it names the required repository, and passes that asserted name
to every later call; a second read would let a lane move the calls after the check.
The nightly CodeQL evidence reporter keeps its `gh` in place: its workflow checks out only the
reporter's own files from the trusted commit into a fresh runner, so there is no lane config for
Git to read, and importing the placement helper would break that sparse checkout.
Keeping the token secret from same-account processes is outside this
boundary. Every Git-read environment
ignores replace refs. The
orchestrator User role discards inherited GitHub, Git, and Node overrides the same way during
credential lookup and isolated execution.
