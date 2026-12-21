import { getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';

import { classifyChroma } from '../services/classifyChroma';
import { chromaFromSamples } from '../transformers/chromaFromSamples';

/**
 * Estimate the musical key of a cached audio buffer.
 *
 * Krumhansl (1990) ch. 4 defines key finding as the Pearson product-moment
 * correlation between the mean-centred pitch-class distribution and each of the
 * 24 rotated probe-tone profiles. The centring is not decoration: without it the
 * score reduces to a dot product dominated by the profile sums (minor 44.51,
 * major 41.79), so every broadband input reads as minor.
 *
 * Returns `null` when there is nothing to analyse (no cached buffer, or silence).
 * Returns `{ detected: false }` when analysis ran and the material has no key.
 */
export function detectKey(audioBufferId: string): ReturnType<typeof classifyChroma> {
    const buffer = getCachedAudioBuffer({ bufferId: audioBufferId });
    if (!buffer) {
        return null;
    }

    const chroma = chromaFromSamples({
        samples: buffer.getChannelData(0),
        sampleRate: buffer.sampleRate,
    });
    return classifyChroma(chroma);
}
