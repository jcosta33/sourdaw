import { getAudioContext, getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import { FACTORY_LIBRARY_ROOT_ID, renderFactorySamples } from '#/modules/FactorySynthesis/useCases';
import { readBufferChannels } from '#/utils/sampleOutline';

import { ROW_PEAK_COUNT, readSampleFileVersion } from '../../models/SamplePeaks';
import { reduceSamplePeaks } from '../../repositories/libraryPeaks/reduceSamplePeaks';
import { libraryStore } from '../../stores/libraryStore';
import { type SampleWaveform, removeRootWaveforms, setSampleWaveforms } from '../../stores/waveformStore';

type PackPeaks = ReadonlyMap<string, number[] | undefined>;

// One render serves every factory row, and only its peaks are kept. A failed one stays failed, so a row does
// not start another; a rescan of the pack forgets it.
let packPeaks: Promise<PackPeaks> | undefined;
let rescans = 0;

/** Draws every factory row the render answers for, leaving those whose own buffer is resident to it. */
function publishPackPeaks(peaks: PackPeaks): void {
    const drawn: [string, SampleWaveform][] = [];
    for (const record of libraryStore.value?.samples ?? []) {
        const found = peaks.get(record.id);
        const isFactory = record.libraryRootId === FACTORY_LIBRARY_ROOT_ID;
        if (!isFactory || !found || getCachedAudioBuffer({ bufferId: record.id })) {
            continue;
        }
        const version = readSampleFileVersion(record);
        drawn.push([record.id, { libraryRootId: record.libraryRootId, version, status: 'drawn', peaks: found }]);
    }
    setSampleWaveforms(drawn);
}

async function takePackPeaks(): Promise<PackPeaks> {
    const rescansBefore = rescans;
    const samples = await renderFactorySamples(getAudioContext());
    // Rendered for this call alone, so the audio is handed to the worker as it is.
    const sounds = samples.map((sample) => readBufferChannels(sample.buffer));
    const reduced = await reduceSamplePeaks({ sounds, count: ROW_PEAK_COUNT });

    const peaks = new Map(samples.map((sample, index) => [sample.id, reduced[index]]));
    if (rescans === rescansBefore) {
        publishPackPeaks(peaks);
    }
    return peaks;
}

/** Drops the render and every factory row's waveform, so the rows take them from the rescanned pack. */
export function forgetFactoryWaveforms(): void {
    rescans += 1;
    packPeaks = undefined;
    removeRootWaveforms(FACTORY_LIBRARY_ROOT_ID);
}

/**
 * The peaks of a factory sample: from its resident buffer when there is one, else from a render of the
 * pack. Neither path adds a buffer to the audio cache or writes stored audio.
 */
export async function readFactorySamplePeaks(sampleId: string): Promise<number[] | undefined> {
    const resident = getCachedAudioBuffer({ bufferId: sampleId });
    if (resident) {
        // The resident buffer stays whole for whoever plays it.
        const copies = readBufferChannels(resident).map((channel) => channel.slice());
        const [peaks] = await reduceSamplePeaks({ sounds: [copies], count: ROW_PEAK_COUNT });
        return peaks;
    }
    packPeaks ??= takePackPeaks();
    return (await packPeaks).get(sampleId);
}
