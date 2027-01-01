# ProjectVersioning module — Agent Guidelines

User-facing snapshot version control for projects, including point-in-time milestone creation, version restoration, and version branch creation (live multi-peer CRDT history belongs to CrdtDocument).

## Public Contract Surface

Public surface: `useCases/index.ts`, `stores/index.ts`.

## Key Subsystems

- **Snapshot Management**: `snapshotHelpers/captureSnapshot.ts` serializes active project state; `snapshotHelpers/restoreSnapshot.ts` hydrates a historical snapshot back into active stores.
- **Version Lifecycle**: `createProjectVersion.ts` and `restoreVersion.ts` handle milestone commits and restores.
- **Branching**: `branching/createVersionBranch.ts` creates user milestone branches.

## Invariants & Traps

- The version store composes the shared plain-JSON adapter and persists metadata only, with snapshot owner but empty payload and zero size. The live store retains the payload.

- **Snapshot vs CRDT Branches**: Version control branches represent user-created snapshot milestones, distinct from Automerge collaborative branches in `CrdtDocument`.
- **Destructive Restore Guard**: Restoring a version replaces current active project state; uncommitted modifications should be verified or versioned beforehand.
