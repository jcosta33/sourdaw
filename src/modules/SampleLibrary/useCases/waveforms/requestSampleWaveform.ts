import { logger } from '#/infra/logger/appLogger';
import { FACTORY_LIBRARY_ROOT_ID } from '#/modules/FactorySynthesis/useCases';

import { type SampleRecord, isRootReady } from '../../models/LibraryTypes';
import { readSampleFileVersion } from '../../models/SamplePeaks';
import { readStoredPeaks } from '../../repositories/libraryPeaks/readStoredPeaks';
import { writeStoredPeaks } from '../../repositories/libraryPeaks/writeStoredPeaks';
import { libraryStore } from '../../stores/libraryStore';
import { type SampleWaveform, setSampleWaveform, waveformStore } from '../../stores/waveformStore';

import { readFactorySamplePeaks } from './readFactorySamplePeaks';
import { runInPeaksQueue } from './runInPeaksQueue';
import { takeFileSamplePeaks } from './takeFileSamplePeaks';

/** A disconnect or a rescan takes a claim away while its job waits or reads. */
function isClaimed(sampleId: string, claim: SampleWaveform): boolean {
    return waveformStore.value?.bySampleId.get(sampleId) === claim;
}

/** Records how a claim ended, unless it was taken away in the meantime. */
function settleClaim(sampleId: string, claim: SampleWaveform, peaks: readonly number[] | undefined): void {
    if (!isClaimed(sampleId, claim)) {
        return;
    }
    const { libraryRootId, version } = claim;
    if (!peaks) {
        setSampleWaveform(sampleId, { libraryRootId, version, status: 'none' });
        return;
    }
    setSampleWaveform(sampleId, { libraryRootId, version, status: 'drawn', peaks });
}

async function drawFileWaveform(sample: SampleRecord, claim: SampleWaveform): Promise<void> {
    // The record's own version decides, so a stored waveform costs no file read.
    const stored = await readStoredPeaks(sample.id);
    if (stored?.fingerprint === claim.version) {
        settleClaim(sample.id, claim, stored.peaks);
        return;
    }
    const peaks = await takeFileSamplePeaks(sample);
    if (!isClaimed(sample.id, claim)) {
        return;
    }
    settleClaim(sample.id, claim, peaks);
    if (peaks) {
        await writeStoredPeaks({
            sampleId: sample.id,
            libraryRootId: sample.libraryRootId,
            fingerprint: claim.version,
            peaks,
        });
    }
}

async function drawWaveform(sample: SampleRecord, claim: SampleWaveform): Promise<void> {
    if (!isClaimed(sample.id, claim)) {
        return;
    }
    if (sample.libraryRootId === FACTORY_LIBRARY_ROOT_ID) {
        settleClaim(sample.id, claim, await readFactorySamplePeaks(sample.id));
        return;
    }
    await drawFileWaveform(sample, claim);
}

/**
 * Takes a sample's waveform peaks, once per session and file version. A sample that cannot be read has
 * none, and one in a root that is not ready is left for when it is.
 */
export async function requestSampleWaveform(sample: SampleRecord): Promise<void> {
    const root = libraryStore.value?.roots.find((candidate) => candidate.id === sample.libraryRootId);
    if (!root || !isRootReady(root)) {
        return;
    }
    const version = readSampleFileVersion(sample);
    if (waveformStore.value?.bySampleId.get(sample.id)?.version === version) {
        return;
    }
    const claim: SampleWaveform = { libraryRootId: sample.libraryRootId, version, status: 'pending' };
    setSampleWaveform(sample.id, claim);

    await runInPeaksQueue(async () => {
        try {
            await drawWaveform(sample, claim);
        } catch (error) {
            logger.warn('[libraryWaveforms] A sample has no waveform', { sampleId: sample.id, error });
            settleClaim(sample.id, claim, undefined);
        }
    });
}
