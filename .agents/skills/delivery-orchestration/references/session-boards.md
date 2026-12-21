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
when the project's issue-status sync is on, GitHub keeps the two aligned and a change to a
well-named built-in `Status` option updates the native status per GitHub's documentation because the
option names match — that is a native issue change, not a board-only edit. `issue:claim`,
`issue:release` and `issue:handback` apply only to real issues. A draft has no native status, so its
Project `Status` is its only state. No session-board command writes native or Project status, labels
or claims.

## Template

The operator's user-level private template is titled exactly `Sourdaw session template`, is open,
and is linked to `jcosta33/sourdaw`. Resolve it by title at runtime; never record its project number
or node ids in code, tests or docs.

Template contents:

- Fields: built-in `Status` with options `Backlog`, `Todo`, `In progress`, `In review`, `Done`,
  `Not planned`, and a `Workstream` TEXT field. There is no `Priority`, `Kind` or `Area` field.
- Views: `All work` (table, no filter, visible Title/Status/Workstream), `Work board` (board, no
  filter), `Drafts` (table, filter `is:draft`), `Issues` (table, filter `is:issue`), `Pull requests`
  (table, filter `is:pr`).
- Six enabled built-in workflows: Auto-add sub-issues to project, Auto-close issue, Item added to
  project, Item closed, Pull request linked to issue and Pull request merged. No filter-based
  `Auto-add to project` workflow exists.
- The template short description begins `Template:`. Its README has no mutable counts.

`pnpm session-board open` copies the template with `copyProjectV2`, then sets the new board's short
description to the session-board marker, links it back to `jcosta33/sourdaw` and adds the requested
items. The copy stays a private user-level project; no command makes a board public.

Copies keep all fields (including select option identity), views, filters, visible-field
configuration and the six enabled built-in workflows. They do not keep the repository link, short
description, README or public visibility, which is why `open` re-links and marks the board.
`copyProjectV2` does not copy the automatic repository-filter `Auto-add to project` workflow, so a
copy has no automatic intake. Nothing selects issues, creates issues or adds an auto-add workflow.

### Operator-only issue-status sync

`Sync with issue status` is UI-only: no public GraphQL mutation or field reads or writes it. The
operator enables it ONCE on the template project via **Workflows → Statuses → Sync with issue
status**. Copies keep that setting. The CLI cannot read or toggle it and its presence is not
verified by any command or test; do not claim it is verified. An operator can confirm it in the
template's workflow settings.

## Commands

Run these from the protected primary checkout. `session-board` is a trusted operator-credential
command: it authenticates as the verified `jcosta33` User, refuses to run outside the protected
primary and does not change issue state.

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
shapes are refused. `--help` at any position prints the usage without the launcher environment or
credentials; syntax errors fail before authentication.

`open` trims the title, rejects an empty, overlong or control-character title, and refuses a title
that matches any project of the owner case-insensitively — open or closed, including the template.
It accepts any mix of optional `--issue` numbers and `--draft` titles; both lists must be unique
within the invocation. Each issue number must name a real issue in `jcosta33/sourdaw`, open or
closed. With no `--issue` or `--draft`, `open` creates an empty board. Validation runs before the
copy. The created board is printed as its number and URL.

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
that is already on the board returns success; the add is idempotent. `add-pr` only accepts a pull
request, not an issue number. `add-draft` creates a project-only draft, with an optional body.
`list` is read-only and prints number, state (open or closed), title and URL for every project whose
short description starts with `Sourdaw session board`; it shows open and closed session boards and
never lists the template or legacy boards.

`open` is not atomic. If a step after the copy fails, its error names the new board's number and
URL and the steps that already completed, and the board is not rolled back. Set the marker if it is
missing, then resume with `add-issues` or `add-draft` for the remainder.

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
  They write no native or Project status fields.
