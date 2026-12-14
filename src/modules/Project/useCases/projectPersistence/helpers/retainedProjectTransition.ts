import { projectStore, type ProjectStoreState } from '../../../stores/projectStore';

type RetainedTransientFlags = Pick<ProjectStoreState, 'initialized' | 'loading'>;

type ActiveClaim = {
    flags: RetainedTransientFlags;
    projectId: string | undefined;
    createdAt: number;
};

let activeClaim: ActiveClaim | null = null;
let pendingOutgoingEdit = false;
let teardownSuppressionDepth = 0;

function matchesClaimedProject(claim: ActiveClaim, project: ProjectStoreState): boolean {
    return project.loading && project.projectId === claim.projectId && project.createdAt === claim.createdAt;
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
    claimLoading(project: ProjectStoreState, nextFlags: Partial<RetainedTransientFlags>): RetainedTransientFlags {
        if (activeClaim !== null && matchesClaimedProject(activeClaim, project)) {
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
        };
        projectStore.set({
            ...project,
            ...nextFlags,
        });
        return flags;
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
    restoreAfterAbort(): boolean {
        const claim = activeClaim;
        activeClaim = null;
        if (!projectStore.value || !claim) {
            pendingOutgoingEdit = false;
            return false;
        }
        projectStore.set({
            ...projectStore.value,
            ...claim.flags,
        });
        return true;
    },

    /** Clear the active claim and pending outgoing edit when CRDT authority switches. */
    commitAuthority(): void {
        activeClaim = null;
        pendingOutgoingEdit = false;
    },

    /** Run audio-graph teardown/rebuild without recording store writes as outgoing edits. */
    runWithoutOutgoingEditTracking<T>(operation: () => T): T {
        teardownSuppressionDepth += 1;
        try {
            return operation();
        } finally {
            teardownSuppressionDepth -= 1;
        }
    },
};
