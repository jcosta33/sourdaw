# Session boards

A session board is a user-level GitHub Project owned by `jcosta33`, used by exactly one orchestrator
session as a view of its work. Membership defines that session's scope. It is not another source of
workflow truth and not a claim mechanism: claiming, native status and delivery records stay on the
tracker and the pull request.

## Item kinds and status

A session board holds any mix of:

- project-only GitHub Project drafts — no repository issue exists;
- issue-backed items — an existing real issue, usually backlog work picked up for this session;
- optional pull-request items.

Orchestrators may create their own work items. Issues are a backlog for future work, not mandatory
task cards for work already underway; do not create issues only to represent current session work.

The native GitHub Issue.status is canonical for real issues. The project `Status` is a view of it:
when the project's issue-status sync is on, GitHub keeps the two aligned by matching option names
per GitHub's documentation — a board move is a native issue change, not a board-only edit. Moving an
open issue's item to `Done` or `Not planned` closes it; moving a closed issue's item to an open
status (`Backlog`, `Todo`, `In progress`, `In review`) reopens it. The project `Duplicate` option
does not change native status from a board move (closing as duplicate needs the duplicate issue),
and the enabled `Auto-close issue` workflow can close an issue on `Done`. `issue:claim`,
`issue:release` and `issue:handback` apply only to real issues. A draft has no native status, so
its Project `Status` is its only state.

Session-board commands send no issue or status-field mutation of their own, but adding an issue is
not inert. GitHub's `Item added to project` workflow sets the item's Project Status; with sync on,
it uses the option matching the issue's native status, or the configured fallback (`Todo`) when no
option matches, and adding an issue with a Status counts as a move that can write the native
status. That is why `open` and `add-issues` refuse an issue whose native status is unset or has no
matching board Status option, and why they require the board's options to cover every live
repository planning status before any write.

## Template

The operator's user-level private template is titled exactly `Sourdaw session template`, is open,
and is linked to `jcosta33/sourdaw`. Resolve it by title at runtime; never record its project number
or node ids in code, tests or docs.

Template contents:

- Fields: built-in `Status` with options `Draft`, `Backlog`, `Todo`, `In progress`, `In review`, `Done`,
  `Not planned`, `Duplicate`, and a `Workstream` TEXT field. There is no `Priority`, `Kind` or `Area`
  field.
- Views: `All work` (table, no filter, visible Title/Status/Workstream), `Work board` (board, no
  filter), `Drafts` (table, filter `is:draft`), `Issues` (table, filter `is:issue`), `Pull requests`
  (table, filter `is:pr`).
- Five enabled built-in workflows: Auto-close issue, Item added to project, Item closed, Pull request
  linked to issue and Pull request merged. `Auto-add sub-issues to project` was deleted. No
  filter-based `Auto-add to project` workflow exists.
- The template short description begins `Template:`. Its README has no mutable counts.

The CLI reads project workflows before mutating: `open` reads the template's workflows and
`add-issues` reads the target board's. Both refuse before any mutation when an automatic-intake
workflow named exactly `Auto-add sub-issues to project` or `Auto-add to project` is enabled; either
workflow with `enabled: false` is allowed. This protects ordering mistakes as well as the operator
upgrade procedure: adding Draft/Duplicate to the template without removing `Auto-add sub-issues to
project` is refused by the CLI until the workflow is removed. Pre-repair boards still carry that
workflow and the older option set, so this guard and the Status coverage check refuse them until the
operator upgrade; they are the follow-up adoption set and are not edited here. The template has
neither automatic-intake workflow enabled, and a copy does not carry the repository-filter
`Auto-add to project` workflow.

`pnpm session-board open` copies the template with `copyProjectV2`, then sets the new board's short
description to the session-board marker, links it back to `jcosta33/sourdaw` and adds the requested
items. The copy stays a private user-level project; no command makes a board public.

Copies keep all fields (including select option identity), views, filters, visible-field
configuration and the five enabled built-in workflows. They do not keep the repository link, short
description, README or public visibility, which is why `open` re-links and marks the board.
`copyProjectV2` does not copy the automatic repository-filter `Auto-add to project` workflow, so a
copy has no automatic intake. For boards copied from the repaired template, membership is explicit:
nothing selects issues, creates issues or adds an auto-add workflow. Pre-repair boards retain the
old Status options and workflows and are refused by the new preflight and workflow guard until the
operator upgrade; they are the follow-up adoption set and must not be edited here.

### Operator-only issue-status sync

`Sync with issue status` is UI-only: no public GraphQL mutation or field reads or writes it. The
operator enables it ONCE on the template project via **Workflows → Statuses → Sync with issue
status**. Copies keep that setting. The CLI cannot read or toggle it and its presence is not
verified by any command or test; do not claim it is verified. An operator can confirm it in the
template's workflow settings.

## Commands

Run these from the protected primary checkout. `session-board` is a trusted operator-credential
command: it authenticates as the verified `jcosta33` User, refuses to run outside the protected
primary, and sends no issue or status-field mutation. GitHub's workflows and issue-status sync can
still move native status when an issue is added or an issue-backed item's Status is changed (see
above).

```sh
pnpm session-board open <title> [--issue <number>]... [--draft <title>]...
pnpm session-board add-issues <board> <number>...
pnpm session-board add-draft <board> <title> [--body <text>]
pnpm session-board add-pr <board> <number>...
pnpm session-board list
pnpm session-board retire <board>
```

`<board>` is either the decimal user-project number or the exact URL
`https://github.com/users/jcosta33/projects/<number>` (a trailing slash is allowed). Other URL
shapes are refused. `pnpm session-board --help` or `pnpm session-board <command> --help` prints the
usage without the launcher environment or credentials; `--help` after an option value is that
value, not a help request. Syntax errors fail before authentication.

`open` trims the title, rejects an empty, overlong or control-character title, and refuses a title
that matches any project of the owner case-insensitively — open or closed, including the template.
It accepts any mix of optional `--issue` numbers and `--draft` titles; both lists must be unique
within the invocation. Each issue number must name a real issue in `jcosta33/sourdaw`, open or
closed. With no `--issue` or `--draft`, `open` creates an empty board. Validation runs before the
copy. The created board is printed as its number and URL.

Before the copy, `open` also reads the repository's live planning statuses and the template
`Status` options. Every live planning status must have a matching option, or it refuses. Each
`--issue` must then have a non-null native status that matches a template option; an unset or
unmatched native status is refused before the copy because, with issue-status sync on, GitHub's
`Item added to project` workflow could otherwise write a native status. The CLI's normalizer is
deliberately conservative: it trims, lowercases and collapses runs of whitespace only. GitHub's
documented sync matching also ignores case, extra spaces and emoji, so the CLI's refusal of a name
such as `🚀 Todo` is safety margin, not GitHub's matching rule. Punctuation, full-width variants and
emoji differences are refused by the coverage and issue checks.

`open` also reads the template's workflows before the copy and refuses an enabled automatic-intake
workflow (`Auto-add sub-issues to project` or `Auto-add to project`); see Template. The workflow
list is read through the project's paginated `workflows` connection and malformed or partial data
fails closed.

A fully draft-only session:

```sh
pnpm session-board open "Session: Polish onboarding"
# prints the new board number, e.g. #123
pnpm session-board add-draft <board> "Sketch the onboarding flow" --body "Initial notes"
```

An issue-backed session:

```sh
pnpm session-board open "Session: Fix export" --issue 4321 --draft "Investigate the crash"
pnpm session-board add-issues <board> 4322 4323
pnpm session-board add-pr <board> 5001
```

`add-issues` and `add-pr` verify each number exists (`repository.issue(number)` or
`repository.pullRequest(number)`), then add its node id with `addProjectV2ItemById`. Adding an item
that is already on the board returns success; the add is idempotent. Repeated numbers within one
invocation are refused. `add-issues` applies the same preflight as `open` against the board's own
`Status` options: every live planning status must be covered and every issue must have a non-null
native status matching an option before any item is added. `add-pr` only accepts a pull request, not
an issue number. `add-issues` also reads the target board's workflows and refuses an enabled
automatic-intake workflow (`Auto-add sub-issues to project` or `Auto-add to project`) before any
add. `add-draft` creates a project-only draft, with an optional body. `list` is
read-only and prints number, state (open or closed), title and URL for every project whose short
description starts with `Sourdaw session board`; it shows open and closed session boards and never
lists the template or legacy boards.

`open` is not atomic. If a step after the copy fails, its error names the new board's number and
URL and the steps that already completed, and the board is not rolled back. No CLI command repairs
an existing board's description or repository link. If the session-board description marker was
not set, set the short description in the GitHub Project's settings UI to exactly
`Sourdaw session board: one orchestrator session's view of its work.`; if the repository link
failed, link the Project to `jcosta33/sourdaw` there. Then resume with `add-issues` or `add-draft`
for the remainder.

### Guards and retirement

Board-mutating commands require the session-board short-description marker. The template, the
legacy `Sourdaw · ...` projects and any other project are refused. `add-issues`, `add-draft` and
`add-pr` also require the board to be open.

```sh
pnpm session-board list
pnpm session-board retire <board>
```

`retire` closes the Project with `updateProjectV2` (`closed: true`) and never touches an issue's
native status; its history stays readable. Retiring an already-closed session board succeeds without
a mutation. Never mass-retire boards without explicit operator go-ahead.

## Boundaries

- `lane:publish --project <title>` is the publish-time path for linking a PR to a project; its
  project argument is optional and explicit, with no inheritance or routing from a session board.
- `issue:file` stays project-free. If the session needs a new real issue, use the `issue:file`
  backlog path and then `issue:claim`; do not create issues through the board.
- Session-board commands never choose issues, never create issues and never claim or release one.
  Their own GraphQL sends no status-field or issue mutation; GitHub's workflows and sync can still
  write a Project or native status when an issue is added or an issue-backed item's Status is
  moved (see above), which the coverage and native-status checks bound.

## Known limits

- The configured fallback option of the `Item added to project` workflow is not readable through the
  API; the preflight relies on GitHub's documented fallback rather than reading that setting.
- Status, option and workflow reads are a point-in-time snapshot; a concurrent change between the
  preflight and the add is not observed.
- The board's `Status` field is found by its exact name `Status`; a differently named single-select
  field is refused by the missing-field check.
