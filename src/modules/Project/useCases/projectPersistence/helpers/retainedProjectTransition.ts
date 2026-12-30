import { isCanonicalProjectId } from '../../../models/ProjectData';
import { projectStore, type ProjectStoreState } from '../../../stores/projectStore';

type RetainedTransientFlags = Pick<ProjectStoreState, 'initialized' | 'loading'>;

type ActiveClaim = {
    flags: RetainedTransientFlags;
    projectId: string | undefined;
    createdAt: number;
    identityMigrationPending: boolean;
};

let activeClaim: ActiveClaim | null = null;
let activeOwner: unknown = null;
let pendingOutgoingEdit = false;
let teardownSuppressionDepth = 0;

function matchesClaimedProject(claim: ActiveClaim, project: ProjectStoreState): boolean {
    if (!project.loading || project.createdAt !== claim.createdAt) {
        return false;
    }
    return (
        claim.projectId === undefined ||
        project.projectId === claim.projectId ||
        (!isCanonicalProjectId(claim.projectId) && isCanonicalProjectId(project.projectId)) ||
        (claim.identityMigrationPending && !isCanonicalProjectId(project.projectId))
    );
}

/**
 * Coordinates transient `projectStore` flags and pre-switch outgoing edits
 * across overlapping project replacement transitions.
 *
 * Retained-flags contract: the first pre-switch claim for an outgoing project
 * captures its original `{ initialized, loading }` flags. Overlapping
 * replacements while `loading` is already `true` preserve that first claim's
 * flags instead of capturing `loading: true`, while still applying their own
 * `nextFlags`. Only an abort while the claim is active restores those flags;
 * switching CRDT authority clears the claim.
 *
 * Pre-switch outgoing-edit contract: `markDirty` records edits that arrive
 * while `loading` is `true` for an active claim (excluding graph teardown and
 * rebuild inside `runWithoutOutgoingEditTracking`). Successful saves or
 * discards clear the pending edit, authority switch discards it, and an abort
 * consumes it once `loading` is cleared.
 */
export const retainedProjectTransition = {
    /** Claim `nextFlags` on `project`, preserving the original retained flags if already claimed. */
    claimLoading(
        project: ProjectStoreState,
        nextFlags: Partial<RetainedTransientFlags>,
        owner?: unknown
    ): RetainedTransientFlags {
        if (activeClaim !== null && matchesClaimedProject(activeClaim, project)) {
            if (owner !== undefined) {
                activeOwner = owner;
            }
            projectStore.set({
                ...project,
                ...nextFlags,
            });
            return activeClaim.flags;
        }
        pendingOutgoingEdit = false;
        const flags: RetainedTransientFlags = {
            initialized: project.initialized,
            loading: project.loading,
        };
        activeClaim = {
            flags,
            projectId: project.projectId,
            createdAt: project.createdAt,
            identityMigrationPending: Boolean(project.identityMigrationPending),
        };
        activeOwner = owner ?? null;
        projectStore.set({
            ...project,
            ...nextFlags,
        });
        return flags;
    },

    /** Transfer ownership of an active claim to a superseding transition before it claims flags. */
    adoptOwner(owner: unknown): void {
        if (activeClaim !== null) {
            activeOwner = owner;
        }
    },

    /** True when an active claim exists and belongs to `owner`. */
    isOwner(owner: unknown): boolean {
        return activeClaim !== null && activeOwner === owner;
    },

    /** True when the live store still belongs to an active pre-switch claim. */
    hasActiveClaim(): boolean {
        return (
            activeClaim !== null &&
            projectStore.value !== null &&
            matchesClaimedProject(activeClaim, projectStore.value)
        );
    },

    /** Record an outgoing project edit made while `loading` hides it from `markDirty`. */
    recordEditWhileLoading(): void {
        if (teardownSuppressionDepth > 0) {
            return;
        }
        if (
            projectStore.value !== null &&
            activeClaim !== null &&
            matchesClaimedProject(activeClaim, projectStore.value)
        ) {
            pendingOutgoingEdit = true;
        }
    },

    /** True while an outgoing edit that `markDirty` could not mark waits to be accounted for. */
    hasPendingOutgoingEdit(): boolean {
        return pendingOutgoingEdit;
    },

    /** Consume and return whether an outgoing edit is pending once `loading` is cleared. */
    consumePendingOutgoingEditIfReady(): boolean {
        if (!pendingOutgoingEdit || projectStore.value?.loading) {
            return false;
        }
        pendingOutgoingEdit = false;
        return true;
    },

    /** Clear any pending outgoing edit after a save or discard accounts for it. */
    clearPendingOutgoingEdit(): void {
        pendingOutgoingEdit = false;
    },

    /** Restore the retained flags on pre-switch abort; returns true if flags were restored. */
    restoreAfterAbort(owner?: unknown): boolean {
        if (owner !== undefined && activeOwner !== owner) {
            return false;
        }
        const claim = activeClaim;
        activeClaim = null;
        activeOwner = null;
        const currentProject = projectStore.value;
        if (!currentProject || !claim || !matchesClaimedProject(claim, currentProject)) {
            pendingOutgoingEdit = false;
            return false;
        }
        projectStore.set({
            ...currentProject,
            ...claim.flags,
        });
        return true;
    },

    /** Clear the active claim and pending outgoing edit when CRDT authority switches. */
    commitAuthority(): void {
        activeClaim = null;
        activeOwner = null;
        pendingOutgoingEdit = false;
    },

    /** Run audio-graph teardown/rebuild without recording store writes as outgoing edits. */
    runWithoutOutgoingEditTracking<TResult>(operation: () => TResult): TResult {
        teardownSuppressionDepth += 1;
        try {
            return operation();
        } finally {
            teardownSuppressionDepth -= 1;
        }
    },
};
