import { crustSplitFrequencies, type CrustSplitSettings } from './crustCrossoverFrequencies';

/** A filter's answer at one frequency: how much it passes, and how far round it turns it. */
export type CrustComplex = { re: number; im: number };

type CrustFilterKind = 'lowpass' | 'highpass';

const UNITY: CrustComplex = { re: 1, im: 0 };
const NOTHING: CrustComplex = { re: 0, im: 0 };

const added = (first: CrustComplex, second: CrustComplex): CrustComplex => ({
    re: first.re + second.re,
    im: first.im + second.im,
});

const multiplied = (first: CrustComplex, second: CrustComplex): CrustComplex => ({
    re: first.re * second.re - first.im * second.im,
    im: first.re * second.im + first.im * second.re,
});

function divided(first: CrustComplex, second: CrustComplex): CrustComplex {
    const power = second.re ** 2 + second.im ** 2;
    const product = multiplied(first, { re: second.re, im: -second.im });

    return { re: product.re / power, im: product.im / power };
}

export const crustMagnitude = ({ re, im }: CrustComplex): number => Math.hypot(re, im);

/** One second-order Butterworth section at one frequency, designed as the engine designs it. */
export function crustSectionResponse(
    kind: CrustFilterKind,
    cutoffHz: number,
    sampleRate: number,
    frequencyHz: number
): CrustComplex {
    const cutoff = (2 * Math.PI * cutoffHz) / sampleRate;
    const alpha = Math.sin(cutoff) / (2 * Math.SQRT1_2);
    const cosine = Math.cos(cutoff);
    const outer = kind === 'lowpass' ? (1 - cosine) / 2 : (1 + cosine) / 2;
    const middle = kind === 'lowpass' ? 2 * outer : -2 * outer;

    const angle = (2 * Math.PI * frequencyHz) / sampleRate;
    const oneBack: CrustComplex = { re: Math.cos(angle), im: -Math.sin(angle) };
    const twoBack = multiplied(oneBack, oneBack);
    const polynomial = (now: number, first: number, second: number): CrustComplex => ({
        re: now + first * oneBack.re + second * twoBack.re,
        im: first * oneBack.im + second * twoBack.im,
    });

    return divided(polynomial(outer, middle, outer), polynomial(1 + alpha, -2 * cosine, 1 - alpha));
}

/**
 * What each band passes at one frequency, lowest first. A split is the same section twice on each side, and a band
 * taken off below a later split goes through that split's two sides summed, which keeps the bands in step.
 */
export function crustBandResponses(
    splitsHz: readonly number[],
    sampleRate: number,
    frequencyHz: number
): CrustComplex[] {
    const side = (kind: CrustFilterKind, cutoffHz: number): CrustComplex => {
        const section = crustSectionResponse(kind, cutoffHz, sampleRate, frequencyHz);
        return multiplied(section, section);
    };
    const splits = splitsHz.map((hz) => ({ low: side('lowpass', hz), high: side('highpass', hz) }));

    const bands: CrustComplex[] = [];
    let above = UNITY;

    for (const [index, split] of splits.entries()) {
        const band = splits
            .slice(index + 1)
            .reduce((passed, later) => multiplied(passed, added(later.low, later.high)), multiplied(above, split.low));
        bands.push(band);
        above = multiplied(above, split.high);
    }

    return [...bands, above];
}

/** What the bands add up to when each is passed at its own gain. */
export function crustBandSum(responses: readonly CrustComplex[], gains: readonly number[]): CrustComplex {
    return gains.reduce((total, gain, band) => {
        const response = responses[band];
        if (response === undefined) {
            throw new Error(`Crust has no response for band ${band}`);
        }
        return added(total, { re: response.re * gain, im: response.im * gain });
    }, NOTHING);
}

/** How loud each band hears one frequency, lowest band first, in dB under what goes in. */
export function crustBandLevelsDb(settings: CrustSplitSettings, sampleRate: number, frequencyHz: number): number[] {
    const splitsHz = crustSplitFrequencies(settings, sampleRate);
    const responses = crustBandResponses(splitsHz, sampleRate, frequencyHz);

    return responses.map((response) => 20 * Math.log10(crustMagnitude(response)));
}
