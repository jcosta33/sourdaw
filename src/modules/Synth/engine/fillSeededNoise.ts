import { createSeededRandom } from '#/utils/SeededRandom/SeededRandom';

/**
 * Stream seed for each built-in noise buffer. The seeds are fixed so every
 * context and session repeats: an export builds a fresh context per render,
 * and noise drawn from `Math.random()` would make two exports of one project
 * differ. Live playback shares them, so what is heard is what is exported.
 * They are distinct so simultaneous voices stay uncorrelated: buffers drawn
 * from one seed are prefixes of one sequence and would sum coherently.
 */
export const NOISE_STREAM_SEEDS = Object.freeze({
    snare: 0x5eed_0153,
    clap: 0x9e37_79b1,
    rimshot: 0x2c1b_3c6d,
    maracas: 0x7f4a_7c15,
    synth: 0xd1b5_4a33,
});

/** Fill `data` with repeatable white noise in [-1, 1) drawn from the stream `seed`. */
export function fillSeededNoise(data: Float32Array, seed: number): void {
    const random = createSeededRandom(seed);
    for (let i = 0; i < data.length; i++) {
        data[i] = random() * 2 - 1;
    }
}
