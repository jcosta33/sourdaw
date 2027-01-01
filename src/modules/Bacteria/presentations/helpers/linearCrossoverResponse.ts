/** Half the length of the engine's symmetric filter, and its delay in samples. */
const FIR_DELAY = 63;
/** How much of the prototype's impulse response the engine designs from. */
const DESIGN_FRAMES = 512;
/** Enough for every corner on screen, with room for the ones a drag has just left. */
const KEPT_DESIGNS = 16;
const F32_EPSILON = 2 ** -23;

/** The prototype's low-pass sections for each slope: a Butterworth Q, or null for one real pole. */
const SECTIONS: readonly (readonly (number | null)[])[] = [
    [null, null],
    [Math.SQRT1_2, Math.SQRT1_2],
    [null, 1, null, 1],
    [0.541_196_1, 1.306_563, 0.541_196_1, 1.306_563],
];

type Coefficients = { b0: number; b1: number; b2: number; a1: number; a2: number };

function lowPass(q: number | null, corner: number, sampleRate: number): Coefficients {
    if (q === null) {
        const k = Math.tan((Math.PI * corner) / sampleRate);
        return { b0: k / (1 + k), b1: k / (1 + k), b2: 0, a1: (k - 1) / (1 + k), a2: 0 };
    }
    const w0 = (2 * Math.PI * corner) / sampleRate;
    const alpha = Math.sin(w0) / (2 * q);
    const a0 = 1 + alpha;
    const b0 = (1 - Math.cos(w0)) / 2 / a0;
    return { b0, b1: 2 * b0, b2: b0, a1: (-2 * Math.cos(w0)) / a0, a2: (1 - alpha) / a0 };
}

function prototypeImpulse(corner: number, slope: number, sampleRate: number): Float64Array {
    const signal = new Float64Array(DESIGN_FRAMES);
    signal[0] = 1;
    for (const q of SECTIONS[slope] ?? []) {
        const { b0, b1, b2, a1, a2 } = lowPass(q, corner, sampleRate);
        let z1 = 0;
        let z2 = 0;
        for (let frame = 0; frame < DESIGN_FRAMES; frame += 1) {
            const input = signal[frame] ?? 0;
            const output = b0 * input + z1;
            z1 = b1 * input - a1 * output + z2;
            z2 = b2 * input - a2 * output;
            signal[frame] = output;
        }
    }
    return signal;
}

/** Projects made before the corrected design keep the window they were heard with. */
function windowAt(lag: number, corrected: boolean): number {
    const phase = (Math.PI * lag) / FIR_DELAY;
    if (corrected) {
        return 0.42 + 0.5 * Math.cos(phase) + 0.08 * Math.cos(2 * phase);
    }
    return 0.42 - 0.5 * Math.cos(2 * phase) + 0.08 * Math.cos(4 * phase);
}

const scaled = (taps: Float64Array, sum: number): Float64Array => taps.map((tap) => tap / sum);

/** The older design is left as it is where its sum is not above the engine's smallest step. */
function scaledWhereSumAllows(taps: Float64Array, sum: number): Float64Array {
    if (sum > F32_EPSILON) {
        return scaled(taps, sum);
    }
    return taps;
}

/** The corrected design passes the whole signal below the corner where its sum gives no gain to scale by. */
function scaledOrPassingAll(taps: Float64Array, sum: number): Float64Array {
    if (Number.isFinite(sum) && sum > 0) {
        return scaled(taps, sum);
    }
    const centreTapAlone = new Float64Array(FIR_DELAY + 1);
    centreTapAlone[0] = 1;
    return centreTapAlone;
}

/** The filter's centre tap and one side of it: the windowed autocorrelation, scaled towards unity gain for DC. */
function designTaps(corner: number, slope: number, corrected: boolean, sampleRate: number): Float64Array {
    const impulse = prototypeImpulse(corner, slope, sampleRate);
    const taps = new Float64Array(FIR_DELAY + 1);
    let sum = 0;
    for (let lag = 0; lag <= FIR_DELAY; lag += 1) {
        let correlation = 0;
        for (let frame = 0; frame < DESIGN_FRAMES - lag; frame += 1) {
            correlation += (impulse[frame] ?? 0) * (impulse[frame + lag] ?? 0);
        }
        const tap = windowAt(lag, corrected) * correlation;
        taps[lag] = tap;
        sum += lag === 0 ? tap : 2 * tap;
    }
    if (corrected) {
        return scaledOrPassingAll(taps, sum);
    }
    return scaledWhereSumAllows(taps, sum);
}

/** The filter's signed gain at a frequency. */
function responseAt(taps: Float64Array, hz: number, sampleRate: number): number {
    const cosine = Math.cos((2 * Math.PI * hz) / sampleRate);
    let response = taps[0] ?? 0;
    let previous = 1;
    let current = cosine;
    for (let lag = 1; lag <= FIR_DELAY; lag += 1) {
        response += 2 * (taps[lag] ?? 0) * current;
        const next = 2 * cosine * current - previous;
        previous = current;
        current = next;
    }
    return response;
}

type Design = { taps: Float64Array; responses: Map<number, number> };

/** Redrawn many times a second with the same corners, so each design and its points are kept. */
const designs = new Map<string, Design>();

function designFor(corner: number, slope: number, corrected: boolean, sampleRate: number): Design {
    const key = `${corner}:${slope}:${corrected}:${sampleRate}`;
    const design = designs.get(key) ?? {
        taps: designTaps(corner, slope, corrected, sampleRate),
        responses: new Map<number, number>(),
    };
    // Put back last, so the one dropped is the one not asked for longest.
    designs.delete(key);
    designs.set(key, design);
    const oldest = designs.keys().next();
    if (designs.size > KEPT_DESIGNS && !oldest.done) {
        designs.delete(oldest.value);
    }
    return design;
}

type LinearCorner = { corner: number; slope: number; corrected: boolean; sampleRate: number };

/**
 * What the engine's linear-phase split sends below a corner, as a signed gain.
 * The band above takes the delayed input less this.
 */
export function linearLowResponse({ corner, slope, corrected, sampleRate }: LinearCorner, hz: number): number {
    const design = designFor(corner, slope, corrected, sampleRate);
    let response = design.responses.get(hz);
    if (response === undefined) {
        response = responseAt(design.taps, hz, sampleRate);
        design.responses.set(hz, response);
    }
    return response;
}
