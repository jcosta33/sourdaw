import { vi } from 'vitest';

/** An AnalyserNode that reads what a case sets, on a context whose clock the case moves. */
export function createAnalyserFixture(sampleRate = 48_000) {
    const context = { currentTime: 0, sampleRate };
    const signal = {
        /** What every step reads, and the steps that read something else. */
        floor: -Infinity,
        peaks: new Map<number, number>(),
        samples: (_index: number) => 0,
    };
    const analyser = {
        context,
        fftSize: 8192,
        frequencyBinCount: 4096,
        getFloatFrequencyData: vi.fn((levels: Float32Array) => {
            levels.fill(signal.floor);
            for (const [step, level] of signal.peaks) {
                levels[step] = level;
            }
        }),
        getFloatTimeDomainData: vi.fn((samples: Float32Array) => {
            samples.set(samples.map((_, index) => signal.samples(index)));
        }),
    };
    return { analyser: analyser as unknown as AnalyserNode, reads: analyser, context, signal };
}
