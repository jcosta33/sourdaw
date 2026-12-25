---
type: adr
id: 0076
title: A revoked lsof descriptor remains an unresolved open-file veto
status: accepted
date: 2026-12-21
owner: The Sourdaw team
sources:
    - scripts/resourceGuardLsofCensus.ts
    - scripts/laneActivity.ts
    - .agents/decisions/0015-a-guard-must-be-able-to-fail.md
---

# 0076 - A revoked lsof descriptor remains an unresolved open-file veto

## Context

The lane-removal and guard-storage absence proofs enumerate same-user open files with
`lsof -nP -a -u <uid> -F0pftn` and require `parseLsofCensus` to account for every descriptor.
On macOS lsof can print a descriptor as `f347` followed by `n(revoked)` and no `t` field. Its
Darwin libproc `process_vnode` calls `proc_pidfdinfo(PROC_PIDFDVNODEPATHINFO)` and, when that
returns `ENOENT`, enters the name `(revoked)` and returns before `enter_vnode_info` derives the
type and path. lsof calls `process_vnode` only for a `PROX_FDTYPE_VNODE` descriptor, so the
record is a vnode descriptor that may be a regular file, directory or symlink. Its own source
comment says ENOENT "might not always mean the descriptor's vnode has been revoked".

XNU's `PROC_PIDFDVNODEINFO` and `PROC_PIDFDVNODEPATHINFO` flavors both fail at
`vnode_getwithvid` before filling `proc_fileinfo` or any vnode stat data, and
`vnode_getiocount` returns `ENOENT` for a dead vnode. No per-fd `proc_pidinfo` flavor returns
the type, device, inode, offset or flags without resolving the vnode. `PROC_PIDLISTFDS` still
reports `proc_fdtype = PROX_FDTYPE_VNODE`, which does not distinguish the guarded path from any
other file.

A live probe reproduces the premise of #8914. A helper held an open regular file on a throwaway
APFS image. Before detaching the image, lsof reported `f11 tREG n/.../mnt/held.txt`; after
`hdiutil detach -force` lsof exited 0 and reported the same pid and fd as `f11 n(revoked)` with
no type. `parseLsofCensus` accepted the first census and returned `descriptor-type-missing` for
the second while the helper still held fd 11. A descriptor in that state can still reference the
file it was opened on. Treating `(revoked)` as conclusive non-path evidence would let a storage
or lane-cleanup proof declare absence while a regular file remains open. The stranded candidate
d9734b7b17 did exactly that and was not published.

## Decision

An untyped or `(revoked)` lsof record stays an unresolved veto: `parseLsofCensus` returns no
census (`descriptor-type-missing`), and lane removal and guard storage keep refusing
`open-file inspection was incomplete` or retain the storage. Do not accept `(revoked)` as
non-path evidence and do not derive a type from its name. A future change may clear the veto
only with a strict proof that the descriptor cannot reference the guarded path; for example, a
platform query that yields the descriptor's file-system identity and can be compared with the
guarded tree. No such query is available when the vnode lookup returns `ENOENT`.

Operator recovery for a persistent record that blocks lane cleanup: find the holder in
`lsof -nP -a -u "$(id -u)" -F0pftn` (the record has no `t` field and names `(revoked)`),
identify its process, then restart that process or service, or reboot. The reported occurrence
cleared when the holder's KeepAlive agent restarted (#8914). Retry lane cleanup after the
descriptor is gone.

## Consequences

- A host with a persistent typeless revoked descriptor cannot prove open-file absence for lane
  cleanup or guard storage until the holder releases it. The guard reports the incomplete proof
  instead of risking deletion of a lane still in use.
- Real path references still veto removal, and an unknown type still vetoes. Only the
  interpretation of `(revoked)` is at issue, and it gains no exemption.
- A future operator override needs its own accepted decision and must bind an explicit operator
  choice to one descriptor identity. It is not a substitute for a proof and is not part of this
  decision.
