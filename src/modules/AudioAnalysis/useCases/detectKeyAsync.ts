import { getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';

import { extractChroma } from '../repositories/extractChroma';
import { classifyChroma } from '../services/classifyChroma';

export async function detectKeyAsync(
    audioBufferId: string,
    signal: AbortSignal
): Promise<ReturnType<typeof classifyChroma>> {
    const buffer = getCachedAudioBuffer({ bufferId: audioBufferId });
    if (!buffer) {
        return null;
    }
    return classifyChroma(await extractChroma(buffer, signal));
}
