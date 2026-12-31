import { audioBufferCache } from '../stores/audioBufferCache';

type PeekCachedAudioBufferWaveformPeaksInput = {
    bufferId: string;
    numBins: number;
};

/**
 * Peaks for drawing a loaded buffer, or null when it is not loaded. Showing a
 * buffer does not count as using it, so the read leaves its place in the cache
 * and its access time as they were.
 */
export function peekCachedAudioBufferWaveformPeaks({
    bufferId,
    numBins,
}: PeekCachedAudioBufferWaveformPeaksInput): Float32Array | null {
    return audioBufferCache.peekWaveformPeaks(bufferId, numBins);
}
