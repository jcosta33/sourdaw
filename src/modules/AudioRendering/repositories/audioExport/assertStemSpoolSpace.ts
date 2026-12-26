import { logger } from '#/infra/logger/appLogger';

import { NO_STEM_SPOOL_SPACE, STEM_SPOOL_BYTES_PER_SAMPLE } from './stemSpoolLaw';

function describeBytes(bytes: number): string {
    if (bytes >= 1e9) {
        return `${(bytes / 1e9).toFixed(1)} GB`;
    }
    if (bytes >= 1e6) {
        return `${Math.round(bytes / 1e6)} MB`;
    }
    return `${Math.round(bytes / 1e3)} kB`;
}

/**
 * Chromium reports a quota of usage plus at most 10 GiB, whatever the disk holds, so an available amount
 * of about that size says nothing about the free space.
 */
const CAPPED_AVAILABLE_BYTES = 10 * 1024 ** 3;
const CAPPED_TOLERANCE_BYTES = 1024 ** 2;

/** Refuse up front a set that cannot fit. Without an estimate, a full disk still fails the write. */
export async function assertStemSpoolSpace(samples: number): Promise<void> {
    if (!('storage' in navigator) || typeof navigator.storage.estimate !== 'function') {
        return;
    }
    let estimate: StorageEstimate;
    try {
        estimate = await navigator.storage.estimate();
    } catch (error) {
        logger.debug('Free space for stem spools could not be estimated', error);
        return;
    }
    const { quota, usage } = estimate;
    if (quota === undefined || usage === undefined) {
        return;
    }
    const needed = samples * STEM_SPOOL_BYTES_PER_SAMPLE;
    const available = Math.max(0, quota - usage);
    const isCapped = Math.abs(available - CAPPED_AVAILABLE_BYTES) <= CAPPED_TOLERANCE_BYTES;
    if (needed > available && !isCapped) {
        throw new Error(
            `${NO_STEM_SPOOL_SPACE}. This export needs ${describeBytes(needed)} and ${describeBytes(available)} is available.`
        );
    }
}
