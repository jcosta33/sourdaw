/** Made-up vocal-like signals for the dynamic range estimate: phrases, the gaps between them and a compressor. */

export const PHRASE_SAMPLE_RATE = 48_000;

const SYLLABLE_SECONDS = 0.25;
const PHRASE_SECONDS = 3;
const PHRASE_COUNT = 5;
const TONE_HZ = 220;

/** One 3 s phrase of quarter-second syllables peaking at -8, -13 and -18 dBFS in turn. */
function phrase(): Float32Array {
    const out = new Float32Array(Math.round(PHRASE_SECONDS * PHRASE_SAMPLE_RATE));
    const syllable = Math.round(SYLLABLE_SECONDS * PHRASE_SAMPLE_RATE);
    for (let index = 0; index < out.length; index++) {
        const level = 10 ** ((-8 - ((Math.floor(index / syllable) * 5) % 15)) / 20);
        out[index] = level * Math.sin((2 * Math.PI * TONE_HZ * index) / PHRASE_SAMPLE_RATE);
    }
    return out;
}

/** White noise at the given RMS, from a fixed seed. */
function addNoise(samples: Float32Array, rmsDbfs: number): void {
    let seed = 1;
    const amplitude = 10 ** (rmsDbfs / 20) * Math.sqrt(3);
    for (let index = 0; index < samples.length; index++) {
        seed = (seed * 16807) % 2147483647;
        samples[index] = samples[index]! + amplitude * ((seed / 2147483647) * 2 - 1);
    }
}

/** Five phrases, each followed by `gapSeconds` of digital silence, over an optional room noise floor. */
export function phrasesWithGaps(gapSeconds: number, noiseDbfs: number | null = null): Float32Array {
    const gap = Math.round(gapSeconds * PHRASE_SAMPLE_RATE);
    const sung = phrase();
    const out = new Float32Array(PHRASE_COUNT * (sung.length + gap));
    for (let index = 0; index < PHRASE_COUNT; index++) {
        out.set(sung, index * (sung.length + gap));
    }
    if (noiseDbfs !== null) {
        addNoise(out, noiseDbfs);
    }
    return out;
}

/**
 * The phrases of `phrasesWithGaps`, each one's last note fading into the gap after it: it decays
 * exponentially with the time constant `fadeSeconds` from that note's -18 dBFS peak.
 */
export function phrasesWithFades(
    fadeSeconds: number,
    gapSeconds: number,
    noiseDbfs: number | null = null
): Float32Array {
    const gap = Math.round(gapSeconds * PHRASE_SAMPLE_RATE);
    const out = phrasesWithGaps(gapSeconds);
    const sung = out.length / PHRASE_COUNT - gap;
    for (let index = 0; index < PHRASE_COUNT; index++) {
        for (let offset = 0; offset < gap; offset++) {
            const level = 10 ** (-18 / 20) * Math.exp(-offset / (fadeSeconds * PHRASE_SAMPLE_RATE));
            const phase = (2 * Math.PI * TONE_HZ * (sung + offset)) / PHRASE_SAMPLE_RATE;
            out[index * (sung + gap) + sung + offset] = level * Math.sin(phase);
        }
    }
    if (noiseDbfs !== null) {
        addNoise(out, noiseDbfs);
    }
    return out;
}

/** One phrase with a 150 ms fade, sung `delaySeconds` into a 5 s span of steady room noise. */
export function fadingPhraseInNoise(delaySeconds: number, noiseDbfs: number): Float32Array {
    const sung = phrasesWithFades(0.15, 2).slice(0, 5 * PHRASE_SAMPLE_RATE);
    const delay = Math.round(delaySeconds * PHRASE_SAMPLE_RATE);
    const out = new Float32Array(sung.length);
    out.set(sung.subarray(0, sung.length - delay), delay);
    addNoise(out, noiseDbfs);
    return out;
}

export function applyGain(samples: Float32Array, gainDb: number): Float32Array {
    const gain = 10 ** (gainDb / 20);
    return samples.map((sample) => sample * gain);
}

/** 8:1 above -30 dBFS with a 1 ms attack and an 80 ms release, and no make-up gain. */
export function compress(samples: Float32Array): Float32Array {
    const out = new Float32Array(samples.length);
    const attack = Math.exp(-1 / (0.001 * PHRASE_SAMPLE_RATE));
    const release = Math.exp(-1 / (0.08 * PHRASE_SAMPLE_RATE));
    let envelope = 0;
    for (let index = 0; index < samples.length; index++) {
        const magnitude = Math.abs(samples[index]!);
        const smoothing = magnitude > envelope ? attack : release;
        envelope = smoothing * envelope + (1 - smoothing) * magnitude;
        const over = Math.max(0, 20 * Math.log10(Math.max(envelope, 1e-5)) + 30);
        out[index] = samples[index]! * 10 ** ((-over * (1 - 1 / 8)) / 20);
    }
    return out;
}

/** Eight seconds alternating each second between two plateaus 28 dB apart, with no gap. */
export function alternatingPlateaus(): Float32Array {
    const out = new Float32Array(PHRASE_SAMPLE_RATE * 8);
    for (let index = 0; index < out.length; index++) {
        const plateau = Math.floor(index / PHRASE_SAMPLE_RATE) % 2 === 0 ? 0.65 : 0.025;
        out[index] = plateau * Math.sin((2 * Math.PI * TONE_HZ * index) / PHRASE_SAMPLE_RATE);
    }
    return out;
}
