---
type: adr
id: 0073
title: Scratch cleanup runs through an allowlisted script
status: accepted
date: 2026-12-17
owner: The Sourdaw team
sources:
    - scripts/cleanScratch.ts
    - .claude/settings.json
    - docs/agent-artifacts.md
---

# 0073 - Scratch cleanup runs through an allowlisted script

Accepted 2026-12-17. Supersedes nothing.

## Decision

Keep every `.claude/settings.json` deny rule, including the recursive-delete,
`find -delete`, `find -exec` and `xargs` denies. Stale scratch under the fixed roots
is removed only by `node scripts/cleanScratch.ts`. The script has fixed roots, name
rules and a 24-hour age threshold, and takes no path argument. Roots come from the
account's home directory, not `$HOME`. It skips roots reached through a symlink,
symlinks, git checkouts, entries owned by others, names with control characters,
entries with open handles and entries that cross a filesystem boundary (a mounted
volume is never deleted). Age is the newest of modification, status-change and
creation time, and the whole tree is rescanned just before each deletion. It fails
closed, including when the open-handle census times out. Agents use it instead of rewording a delete to evade the deny rules. The
contract lives in [agent artifacts](../../docs/agent-artifacts.md#clean-stale-scratch).

## Rejected alternative

Narrowing the deny rules so scratch deletes pass. Claude Code evaluates deny before
allow, so an allow rule cannot carry an exception ([permissions](https://code.claude.com/docs/en/permissions)).
A deny pattern's `*` matches any text, including `/` and spaces. Enumerating
exceptions would reopen other paths or stay brittle. Relaxing a deny rule also
weakens an agent safety control.

## Residual exposure

The script can remove an idle scratch entry older than 24 hours that another agent
still wanted. Deny rules match command text and are not a security boundary.

Between the final rescan and removal, a mount or new content can still appear. The
open-handle census is taken once per run and sees only processes visible to the
current user.
