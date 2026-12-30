import { getAudioContext, getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import { renderFactorySamples } from '#/modules/FactorySynthesis/useCases';
import { readBufferChannels } from '#/utils/sampleOutline';

import { ROW_PEAK_COUNT } from '../../models/SamplePeaks';
import { reduceSamplePeaks } from '../../repositories/libraryPeaks/reduceSamplePeaks';

// One render serves every factory row, and only its peaks are kept.
let packPeaks: Promise<ReadonlyMap<string, number[] | undefined>> | undefined;

async function takePackPeaks(): Promise<ReadonlyMap<string, number[] | undefined>> {
    const samples = await renderFactorySamples(getAudioContext());
    // Rendered for this call alone, so the audio is handed to the worker as it is.
    const sounds = samples.map((sample) => readBufferChannels(sample.buffer));
    const peaks = await reduceSamplePeaks({ sounds, count: ROW_PEAK_COUNT });
    return new Map(samples.map((sample, index) => [sample.id, peaks[index]]));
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
