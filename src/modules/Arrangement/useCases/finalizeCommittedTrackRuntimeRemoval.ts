import { logger } from '#/infra/logger/appLogger';
import {
    captureProjectRootIdentity,
    DOC_PREFIX_ROOT,
    getCrdtDoc,
    subscribeToCrdtChanges,
} from '#/modules/CrdtDocument/useCases';

import { sanitizeTrackSnapshot } from '../stores/trackSnapshotDecode';
import { trackStore } from '../stores/trackStore';

/**
 * Direct removals share Command's committed-absence fence without changing their history route.
 * No caller awaits a direct removal, so a failed teardown is logged where it settles.
 */
export function finalizeCommittedTrackRuntimeRemoval(
    trackId: string,
    finalizeRuntimeRemoval: () => Promise<void>,
    isCurrent: () => boolean
): void {
    const finalize = (): void => {
        finalizeRuntimeRemoval().catch((error: unknown) => {
            logger.warn(`[Arrangement] the runtime teardown of removed track ${trackId} failed: ${String(error)}`);
        });
    };
    if (!isCurrent()) {
        return;
    }
    const document = getCrdtDoc(DOC_PREFIX_ROOT);
    if (!document || !sanitizeTrackSnapshot(document.tracks).tracks.some((track) => track.id === trackId)) {
        finalize();
        return;
    }
    const rootIdentity = captureProjectRootIdentity();
    let retired = false;
    let unsubscribeProject: () => void = () => undefined;
    let unsubscribeTracks: () => void = () => undefined;
    const retire = (): void => {
        retired = true;
        unsubscribeProject();
        unsubscribeTracks();
    };
    const settle = (): void => {
        if (retired) {
            return;
        }
        const current = getCrdtDoc(DOC_PREFIX_ROOT);
        if (!isCurrent() || !current || captureProjectRootIdentity() !== rootIdentity) {
            retire();
            return;
        }
        if (!sanitizeTrackSnapshot(current.tracks).tracks.some((track) => track.id === trackId)) {
            retire();
            finalize();
            return;
        }
        // Abort republishes the committed row. This removal then owns no future cleanup.
        if (trackStore.value?.tracks.some((track) => track.id === trackId)) {
            retire();
        }
    };
    unsubscribeProject = subscribeToCrdtChanges((docId) => {
        if (docId === undefined || docId === DOC_PREFIX_ROOT) {
            settle();
        }
    });
    unsubscribeTracks = trackStore.subscribe(settle);
}
