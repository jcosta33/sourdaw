import { logger } from '#/infra/logger/appLogger';

import { type SampleRecord, isRootReady } from '../../models/LibraryTypes';
import { readSampleFileVersion } from '../../models/SamplePeaks';
import { readStoredPeaks } from '../../repositories/libraryPeaks/readStoredPeaks';
import { writeStoredPeaks } from '../../repositories/libraryPeaks/writeStoredPeaks';
import { libraryStore } from '../../stores/libraryStore';
import { type SampleWaveform, setSampleWaveform, waveformStore } from '../../stores/waveformStore';

import { openPeaksSource } from './openPeaksSource';
import { runInPeaksQueue } from './runInPeaksQueue';

async function drawWaveform(sample: SampleRecord, claim: SampleWaveform): Promise<void> {
    // A disconnect or a rescan takes the claim away while this waits or reads.
    const isWanted = (): boolean => waveformStore.value?.bySampleId.get(sample.id) === claim;
    if (!isWanted()) {
        return;
    }
    const source = await openPeaksSource(sample);
    if (!source) {
        return;
    }
    const stored = await readStoredPeaks(sample.id);
    if (stored?.fingerprint === source.fingerprint) {
        if (isWanted()) {
            setSampleWaveform(sample.id, { ...claim, peaks: stored.peaks });
        }
        return;
    }
    const peaks = await source.takePeaks();
    if (!peaks || !isWanted()) {
        return;
    }
    setSampleWaveform(sample.id, { ...claim, peaks });
    await writeStoredPeaks({
        sampleId: sample.id,
        libraryRootId: sample.libraryRootId,
        fingerprint: source.fingerprint,
        peaks,
    });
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
    const claim = { libraryRootId: sample.libraryRootId, version };
    setSampleWaveform(sample.id, claim);

    await runInPeaksQueue(async () => {
        try {
            await drawWaveform(sample, claim);
        } catch (error) {
            logger.warn('[libraryWaveforms] A sample has no waveform', { sampleId: sample.id, error });
        }
    });
}
