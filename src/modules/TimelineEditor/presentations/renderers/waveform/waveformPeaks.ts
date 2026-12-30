import { getCachedAudioBufferWaveformPeaks } from '#/modules/AudioEngine/useCases';

const BINS_PER_TILE = 1024;

export function resolveSamplesPerBin(samplesPerHalfPixel: number): number {
    let samplesPerBin = 1;
    while (samplesPerBin * 2 <= samplesPerHalfPixel) {
        samplesPerBin *= 2;
    }
    return samplesPerBin;
}

type PeakReaderInput = {
    bufferId: string;
    lengthSamples: number;
    samplesPerBin: number;
};

/** The highest stored peak a span of samples touches. Tiles are fixed, so scrolling asks for the same ones. */
export type PeakReader = (fromSample: number, toSample: number) => number;

export function createPeakReader({ bufferId, lengthSamples, samplesPerBin }: PeakReaderInput): PeakReader {
    const tileSamples = BINS_PER_TILE * samplesPerBin;
    const lastBin = Math.max(0, Math.ceil(lengthSamples / samplesPerBin) - 1);
    const tiles = new Map<number, Float32Array>();

    const readTile = (tile: number): Float32Array => {
        const stored = tiles.get(tile);
        if (stored) {
            return stored;
        }

        const startSample = tile * tileSamples;
        const endSample = Math.min(lengthSamples, startSample + tileSamples);
        const numBins = Math.ceil((endSample - startSample) / samplesPerBin);
        const peaks = getCachedAudioBufferWaveformPeaks({ bufferId, numBins, startSample, endSample });
        tiles.set(tile, peaks);
        return peaks;
    };

    return (fromSample, toSample) => {
        const first = Math.max(0, Math.min(lastBin, Math.floor(fromSample / samplesPerBin)));
        const last = Math.max(first, Math.min(lastBin, Math.ceil(toSample / samplesPerBin) - 1));

        let peak = 0;
        for (let bin = first; bin <= last; bin++) {
            const value = readTile(Math.floor(bin / BINS_PER_TILE))[bin % BINS_PER_TILE] ?? 0;
            peak = Math.max(peak, value);
        }
        return peak;
    };
}
