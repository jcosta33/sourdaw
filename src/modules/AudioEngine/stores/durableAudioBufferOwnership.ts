/**
 * Pull-model seam for durable audio ownership (issue #3777): the provider the
 * collectors call to fetch saved named owners and the open project's live
 * references. Checkpoint and prepared ownership are checked separately.
 *
 * Ownership is enumerated from the persisted project data at collection time
 * rather than recorded into a second registry, so it cannot drift from what
 * the projects actually reference: a deliberately deleted or superseded record
 * stops contributing its ids, and an id shared by several projects stays owned
 * while any one of them remains.
 *
 * AudioEngine must not import Project, so the composition root
 * (`#/app/initAudioBufferCacheAccess`) fills this port before the first render.
 * A rejecting provider means durable ownership is unknown, so destructive
 * storage operations refuse primary deletion because no buffer can be proven
 * unowned.
 */
export type DurableAudioBufferOwnershipSnapshot = {
    ids: readonly string[];
    /** Local admission witness, rechecked after asynchronous reads. It does
     * not synchronize another renderer or prevent changes during IDB commit. */
    isCurrent: () => boolean;
};

export type DurableAudioBufferOwnershipProvider = () => Promise<
    readonly string[] | DurableAudioBufferOwnershipSnapshot
>;

let provider: DurableAudioBufferOwnershipProvider | null = null;

/** Fills the port, replacing any earlier provider. */
export function setDurableAudioBufferOwnershipProvider(next: DurableAudioBufferOwnershipProvider): void {
    provider = next;
}

/**
 * Resolves the durable owned-id set. A provider rejection propagates to the
 * caller. Reading before the port is filled throws rather than answering
 * "unknown": that would quietly refuse every collection and hide the wiring
 * fault.
 */
export function fetchDurableOwnedAudioBufferIds(): ReturnType<DurableAudioBufferOwnershipProvider> {
    if (provider === null) {
        throw new Error(
            'fetchDurableOwnedAudioBufferIds: durable audio buffer ownership is not registered; call initAudioBufferCacheAccess() from #/app/initAudioBufferCacheAccess (main.tsx does this before the first render)'
        );
    }
    return provider();
}
