import { type FermenterFilterGain, radiansPerSample } from './FermenterFilterGain';

/** The three bands of each vowel A, E, I, O, U as `filter.rs` holds them: centre in Hz, width in Hz, gain. */
type Band = { frequency: number; width: number; gain: number };

const VOWELS = [
    [
        { frequency: 800, width: 80, gain: 1 },
        { frequency: 1150, width: 90, gain: 0.5 },
        { frequency: 2900, width: 120, gain: 0.25 },
    ],
    [
        { frequency: 350, width: 60, gain: 1 },
        { frequency: 2000, width: 100, gain: 0.5 },
        { frequency: 2800, width: 120, gain: 0.3 },
    ],
    [
        { frequency: 270, width: 60, gain: 1 },
        { frequency: 2140, width: 90, gain: 0.35 },
        { frequency: 2950, width: 100, gain: 0.25 },
    ],
    [
        { frequency: 450, width: 40, gain: 1 },
        { frequency: 800, width: 80, gain: 0.35 },
        { frequency: 2830, width: 100, gain: 0.2 },
    ],
    [
        { frequency: 325, width: 50, gain: 1 },
        { frequency: 700, width: 60, gain: 0.3 },
        { frequency: 2700, width: 170, gain: 0.15 },
    ],
] as const satisfies readonly (readonly Band[])[];

function between(from: number, to: number, share: number): number {
    return from * (1 - share) + to * share;
}

/**
 * The cutoff picks the vowel (`voice.rs`: 5 kHz is the last one) and the resonance narrows the three bands.
 * Each band is a band pass that is 0 dB at its centre, and the bands add with their phases.
 */
export function formantGain(cutoff: number, resonance: number): FermenterFilterGain {
    const morph = Math.min(3.999, (cutoff / 5000) * 4);
    const vowel = Math.trunc(morph);
    const share = morph - vowel;
    const sharpness = 0.5 + resonance * 0.3;

    const sourceBands = VOWELS[vowel] ?? VOWELS[0];
    const targetBands = VOWELS[vowel + 1] ?? VOWELS[4];
    const bands = sourceBands.map((from, index) => {
        const to = targetBands[index] ?? from;
        const centre = radiansPerSample(between(from.frequency, to.frequency, share));
        const q = between(from.frequency, to.frequency, share) / (between(from.width, to.width, share) / sharpness);

        return {
            cosine: Math.cos(centre),
            alpha: Math.sin(centre) / (2 * q),
            gain: between(from.gain, to.gain, share),
        };
    });

    return (frequency) => {
        const angle = radiansPerSample(frequency);
        let real = 0;
        let imaginary = 0;

        for (const band of bands) {
            // One band is `j b / (a + j b)`.
            const a = Math.cos(angle) - band.cosine;
            const b = band.alpha * Math.sin(angle);
            const scale = band.gain / (a * a + b * b);
            real += scale * b * b;
            imaginary += scale * a * b;
        }

        return Math.hypot(real, imaginary);
    };
}
