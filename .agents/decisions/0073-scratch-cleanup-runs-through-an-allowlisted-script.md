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

Keep the `.claude/settings.json` deny rules unchanged. That file is the authoritative
list. It includes `rm -rf` of absolute paths and of `~`, `find -delete`, and
`find -exec`, `find -execdir` and `xargs` forms that run `rm`, `mv` or in-place
editors. Stale scratch under the fixed roots
is removed only by `node scripts/cleanScratch.ts`. The script has fixed roots, name
rules and a 24-hour age threshold, and takes no path argument. Roots come from the
account's home directory, not `$HOME`. It skips roots reached through a symlink,
symlinks, git checkouts (the `.git` name is matched in any case), entries owned by
others, names that are not printable ASCII, entries with open handles (matched case-insensitively on macOS) and entries
that cross a filesystem boundary (a mounted volume is never deleted). Age is the
newest of modification, status-change and creation time. Just before each deletion
the entry must still sit directly under a fixed root and match its name rule, the
root must still resolve to itself with no symlink in its path, and the whole tree is
rescanned. A deletion that fails or is refused at the recheck is reported as failed,
the run continues, and the run exits 1. It fails closed: a non-zero `lsof` exit or a
timeout fails the open-handle census, and nothing is deleted. Agents use it instead of rewording a delete to evade the deny
rules, and report skipped entries instead of removing them another way. The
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

The open-handle census is a single snapshot at the start of the run and sees only
processes visible to the current user, so a handle opened afterwards is not seen.
Between the final rescan and removal, a mount or new content can still appear.
