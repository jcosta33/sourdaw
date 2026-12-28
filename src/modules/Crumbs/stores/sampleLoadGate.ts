/**
 * Per-device bookkeeping that guards the Crumbs sample door and its document
 * mirror. Session-lifecycle state, not project truth — the same pattern as the
 * Levain bridge's per-device load sequences and the preview bookkeeping in
 * `crumbsStore.ts`.
 *
 * Two guards, one failure shape each:
 *
 * - The load sequence makes the sample door last-started-wins. Decodes race:
 *   without an epoch the last-FINISHING load wins the store and the document,
 *   so a peer's long file finishing after the local user's short pick silently
 *   reverts the pick. `loadSampleFromPath` begins each load with a sequence
 *   and applies its result only while it is still the latest-started one.
 *
 * - The paired-reconcile hold keeps the persistence mirror quiet while a
 *   reconcile-initiated sample load, with or without a mode change beside it,
 *   is unsettled. Until the decode lands the store still holds the stale
 *   `activeSample`; committing that state — a mid-pair edit's, or a refused
 *   edit's delivered when the project unlocks — would mirror the stale sample
 *   over the peer's document reference, and a failed or slow decode then
 *   erases the reference cross-session (#4764, #6778).
 *
 * Concurrent paired reconciles for one device nest: the hold is a per-device
 * count and releases only when the LAST of them settles, so the first settle
 * of a collapsed pair cannot expose the second's mid-pair state to the mirror.
 * The last release is the pair's convergence point: the reconciler ends the
 * hold and replays the persistence comparison against the settled store
 * (`replayCrumbsDeviceStateCommit`), so the settled state reaches the document
 * even when no further store write ever comes.
 */

const latestSampleLoadSequences = new Map<string, number>();
let nextSampleLoadSequence = 0;

const unsettledPairedReconciles = new Map<string, { count: number }>();

/** Begin a sample load for a device and return its start-order sequence. */
export function beginCrumbsSampleLoad(instanceId: string): number {
    const sequence = ++nextSampleLoadSequence;
    latestSampleLoadSequences.set(instanceId, sequence);
    return sequence;
}

export function readLatestCrumbsSampleLoadSequence(instanceId: string): number | undefined {
    return latestSampleLoadSequences.get(instanceId);
}

/** Whether this sequence is still the device's most-recently-started load. */
export function isLatestCrumbsSampleLoad(instanceId: string, sequence: number): boolean {
    return latestSampleLoadSequences.get(instanceId) === sequence;
}

/**
 * Hold the persistence mirror for a reconcile's sample apply and any mode beside it.
 * Concurrent holds for one device nest.
 */
export function beginCrumbsPairedReconcile(instanceId: string): () => boolean {
    let group = unsettledPairedReconciles.get(instanceId);
    if (!group) {
        group = { count: 0 };
        unsettledPairedReconciles.set(instanceId, group);
    }
    group.count += 1;
    let released = false;
    return () => {
        if (released || unsettledPairedReconciles.get(instanceId) !== group) {
            return false;
        }
        released = true;
        group.count -= 1;
        if (group.count > 0) {
            return false;
        }
        unsettledPairedReconciles.delete(instanceId);
        return true;
    };
}

/** Invalidate all old project holds without affecting future groups. */
export function retireCrumbsPairedReconciles(): void {
    unsettledPairedReconciles.clear();
}

/** Whether a reconcile's sample apply is still unsettled. */
export function hasUnsettledCrumbsPairedReconcile(instanceId: string): boolean {
    return unsettledPairedReconciles.has(instanceId);
}
