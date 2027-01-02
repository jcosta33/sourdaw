import { mixerSnapshotProjectRevisionStore, takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
import {
    captureProjectRevision,
    captureRootDocumentHeads,
    DOC_PREFIX_ROOT,
    projectRevisionMatchesLiveIgnoringSaveWrites,
    subscribeToCrdtChanges,
} from '#/modules/CrdtDocument/useCases';
import { tempoProjectRevisionStore } from '#/modules/Transport/stores';

import { markDirty } from './markDirty';

const EXCLUDED_ROOT_SLOTS: ReadonlySet<string> = new Set(['actionHistory', 'commandBatchIdempotency', 'projectMeta']);
const SAVE_SYNC_ROOT_SLOTS: ReadonlySet<string> = new Set([...EXCLUDED_ROOT_SLOTS, 'arrangements']);

function headsEqual(left: readonly string[], right: readonly string[]): boolean {
    if (left.length !== right.length) {
        return false;
    }
    const sortedLeft = [...left].toSorted();
    const sortedRight = [...right].toSorted();
    return sortedLeft.every((head, index) => head === sortedRight[index]);
}

/**
 * Mark the open project dirty for root CRDT document edits (excluding
 * bookkeeping slots and no-op / playback-only runtime updates) alongside
 * synchronous track, take-lane, tempo, Loop Station, Setlist, and mixer
 * snapshot revision trackers.
 *
 * Shaped like `initGrooveTemplateDirtyTracking`: the subscription is owned by a
 * use case rather than written inline in the composition root, so the wiring a
 * project load has to survive is the wiring a test can install.
 */
export function initProjectDirtyTracking(
    subscribeLoopStationEdits?: (onCommit: () => void) => () => void,
    subscribeSetlistEdits?: (onCommit: () => void) => () => void
): () => void {
    let lastRootHeads = captureRootDocumentHeads();
    let lastProjectRevision = captureProjectRevision();
    const unsubscribeCrdt = subscribeToCrdtChanges((docId, hint) => {
        if (docId !== undefined && docId !== DOC_PREFIX_ROOT) {
            lastProjectRevision = captureProjectRevision();
            return;
        }
        const previousHeads = lastRootHeads;
        const currentHeads = captureRootDocumentHeads();
        lastRootHeads = currentHeads;
        const previousRevision = lastProjectRevision;
        lastProjectRevision = captureProjectRevision();
        if (previousHeads.length > 0 && currentHeads.length > 0 && headsEqual(previousHeads, currentHeads)) {
            return;
        }
        if (docId === DOC_PREFIX_ROOT && hint !== undefined) {
            if (!hint.localSlots.some((slot) => !EXCLUDED_ROOT_SLOTS.has(slot))) {
                return;
            }
            if (
                hint.localSlots.every((slot) => SAVE_SYNC_ROOT_SLOTS.has(slot)) &&
                projectRevisionMatchesLiveIgnoringSaveWrites(previousRevision)
            ) {
                return;
            }
        }
        markDirty();
    });
    const unsubscribeTracks = trackStore.subscribe(() => markDirty());
    const unsubscribeTakeLanes = takeLaneStore.subscribe(() => markDirty());
    const unsubscribeTempo = tempoProjectRevisionStore.subscribe(() => markDirty());
    const unsubscribeLoopStation = subscribeLoopStationEdits?.(() => markDirty());
    const unsubscribeSetlist = subscribeSetlistEdits?.(() => markDirty());
    const unsubscribeMixerSnapshots = mixerSnapshotProjectRevisionStore.subscribe(() => markDirty());
    return () => {
        unsubscribeCrdt();
        unsubscribeMixerSnapshots();
        unsubscribeTracks();
        unsubscribeTakeLanes();
        unsubscribeTempo();
        unsubscribeLoopStation?.();
        unsubscribeSetlist?.();
    };
}
