import { createSeededRandom } from '#/utils/SeededRandom/SeededRandom';

/**
 * Seed every built-in noise buffer starts from. Fixed, so each buffer holds the
 * same samples in every context and every session: an export builds a fresh
 * context per render, and noise drawn from `Math.random()` would make two
 * exports of one project differ. Live playback shares it, so what is heard is
 * what is exported. Still white noise; only the draw is repeatable.
 */
const NOISE_SEED = 0x5eed_0153;

/** Fill `data` with repeatable white noise in [-1, 1). */
export function fillSeededNoise(data: Float32Array): void {
    const random = createSeededRandom(NOISE_SEED);
    for (let i = 0; i < data.length; i++) {
        data[i] = random() * 2 - 1;
    }
}
