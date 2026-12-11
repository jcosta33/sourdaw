import { logger } from '#/infra/logger/appLogger';

import { flushPendingLiveHoldReleases } from './flushPendingLiveHoldReleases';
import { queueOnNativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { pendingLiveHoldMasks } from './pendingLiveHoldReleaseState';

/**
 * Enqueue (never await: this runs inside a chain task) a flush after a batch
 * the engine applied, so a release a refused batch left owed is not stranded
 * until the next live message. Nothing awaits the flush, so its failure is
 * logged here and the release stays owed.
 */
export function flushPendingLiveHoldReleasesAfterApply(): void {
    if (pendingLiveHoldMasks.every((mask) => mask === 0)) {
        return;
    }
    void queueOnNativeLiveGraphSession(flushPendingLiveHoldReleases).catch((error: unknown) => {
        logger.warn('[AudioEngine] live-hold release flush after an applied batch failed:', error);
    });
}
