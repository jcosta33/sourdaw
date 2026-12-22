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

/** Refuse up front a set that cannot fit. Without an estimate, a full disk still fails the write. */
export async function assertStemSpoolSpace(samples: number): Promise<void> {
    if (!('storage' in navigator) || typeof navigator.storage.estimate !== 'function') {
        return;
    }
    const { quota, usage } = await navigator.storage.estimate();
    if (quota === undefined || usage === undefined) {
        return;
    }
    const needed = samples * STEM_SPOOL_BYTES_PER_SAMPLE;
    const available = Math.max(0, quota - usage);
    if (needed > available) {
        throw new Error(
            `${NO_STEM_SPOOL_SPACE}. This export needs ${describeBytes(needed)} and ${describeBytes(available)} is available.`
        );
    }
}
