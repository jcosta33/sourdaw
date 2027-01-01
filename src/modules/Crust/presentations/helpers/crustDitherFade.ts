import { type CrustPatch, effectiveCrustOutputBitDepth } from '../../models/CrustPatch';

/** The word lengths the output can be dithered to. */
export const CRUST_BIT_DEPTHS: readonly CrustPatch['outputBitDepth'][] = [16, 24, 32];

const FADE_BARS = 96;
const FADE_DB = 200;
/** A bar quieter than this, silence included, reads as this. */
const QUIETEST_DB = -210;
/** A bar this far above the tone that went in is noise above the tone. */
const NOISE_EXCESS_DB = 0.5;

export type CrustDitherBar = {
    inputDb: number;
    /** How much of the bar is the tone. What rises above it, up to the output level, is noise. */
    toneDb: number;
    outputDb: number;
};

type Quantiser = (sample: number) => number;

/** The engine's generator: a 32-bit xorshift from a fixed seed, read as a float from -0.5 to 0.5. */
function ditherRandom(): () => number {
    let state = 0xdeadbeef;

    return () => {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return Math.fround(Math.fround(Math.fround(state >>> 0) / 4_294_967_296) - 0.5);
    };
}

/**
 * The engine's dither in its own 32-bit float steps. The noise-shaped modes feed back the error of a second rounding
 * to a grid the sample already stands on, which is always zero, so they run these same steps.
 */
function quantiser(bitDepth: number): Quantiser {
    const random = ditherRandom();
    const step = 2 ** -(bitDepth - 1);

    return (sample) => {
        const noise = Math.fround(random() + random());
        const dithered = Math.fround(Math.fround(sample) + Math.fround(noise * step));
        const steps = dithered / step;
        // A half rounds away from zero.
        return Math.fround(Math.sign(steps) * Math.floor(Math.abs(steps) + 0.5) * step);
    };
}

type Tone = { amplitude: number; samples: number; samplesPerCycle: number };

/** The output level of a tone in dB, where 0 is a full-scale sine. */
function outputLevelDb(output: Quantiser, { amplitude, samples, samplesPerCycle }: Tone): number {
    let energy = 0;
    for (let index = 0; index < samples; index += 1) {
        const sample = Math.fround(amplitude * Math.sin((2 * Math.PI * index) / samplesPerCycle));
        energy += output(sample) ** 2;
    }

    return Math.max(QUIETEST_DB, 10 * Math.log10((2 * energy) / samples));
}

/** A tone fading from full scale to -200 dB through the dither, one bar for each millisecond. */
export function crustDitherFade(
    { dither, outputBitDepth }: Pick<CrustPatch, 'dither' | 'outputBitDepth'>,
    sampleRate: number
): CrustDitherBar[] {
    // With dither off the engine does not round at all.
    const output: Quantiser =
        dither === 'off' ? (sample) => sample : quantiser(effectiveCrustOutputBitDepth(dither, outputBitDepth));
    const perMs = Math.round(sampleRate / 1_000);

    return Array.from({ length: FADE_BARS }, (_, bar) => {
        const inputDb = (-FADE_DB * bar) / (FADE_BARS - 1);
        const tone = { amplitude: 10 ** (inputDb / 20), samples: perMs, samplesPerCycle: perMs };
        const outputDb = outputLevelDb(output, tone);
        const isNoisy = outputDb > inputDb + NOISE_EXCESS_DB;

        return { inputDb, toneDb: isNoisy ? inputDb : outputDb, outputDb };
    });
}

/** The noise the dither leaves in silence at one bit depth, over one second. */
export function crustDitherNoiseDb(bitDepth: CrustPatch['outputBitDepth'], sampleRate: number): number {
    const silence = { amplitude: 0, samples: sampleRate, samplesPerCycle: sampleRate };

    return outputLevelDb(quantiser(bitDepth), silence);
}
