import { type BacteriaConvolutionIr } from '../../models/BacteriaPatch';

import {
    BODY_IR_SECONDS,
    BODY_MODES,
    PICTURE_SAMPLE_RATE,
    SPRING_DISPERSION,
    SPRING_STAGES,
    SPRING_TRANSITION_HZ,
} from './bacteriaEngineConstants';

export type BacteriaBody = Exclude<BacteriaConvolutionIr, ''>;

/** How much of each body's response is drawn. */
const BODY_WINDOW_SECONDS = 0.04;

const WINDOW_SAMPLES = Math.round(PICTURE_SAMPLE_RATE * BODY_WINDOW_SECONDS);

const shortBody = (modes: (typeof BODY_MODES)[keyof typeof BODY_MODES]): Float64Array => {
    const irSamples = Math.round(PICTURE_SAMPLE_RATE * BODY_IR_SECONDS);
    return Float64Array.from({ length: WINDOW_SAMPLES }, (_, index) => {
        if (index >= irSamples) {
            return 0;
        }
        const t = index / PICTURE_SAMPLE_RATE;
        let sample = 0;
        for (const { fall, hz, level } of modes) {
            sample += Math.exp(-t * fall) * Math.sin(2 * Math.PI * hz * t) * level;
        }
        return sample;
    });
};

// The spring's impulse response: stretched all-pass stages, then two loss poles. Its feedback loop takes
// 56 ms, longer than the window, so no echo has returned yet.
const springBody = (): Float64Array => {
    const omega = (2 * Math.PI * SPRING_TRANSITION_HZ) / PICTURE_SAMPLE_RATE;
    const stretch = Math.floor(Math.PI / omega);
    const ratio = Math.tan((Math.PI - stretch * omega) / 2) / Math.tan(omega / 2);
    const fraction = (1 - ratio) / (1 + ratio);
    const signal = new Float64Array(WINDOW_SAMPLES);
    signal[0] = 1;

    for (let stage = 0; stage < SPRING_STAGES; stage += 1) {
        const delay = new Float64Array(stretch);
        let fractionState = 0;
        for (const [index, input] of signal.entries()) {
            const slot = index % stretch;
            const delayed = delay[slot] ?? 0;
            const stretched = fractionState + fraction * delayed;
            fractionState = delayed - fraction * stretched;
            const output = SPRING_DISPERSION * input + stretched;
            delay[slot] = input - SPRING_DISPERSION * output;
            signal[index] = output;
        }
    }

    const loss = 1 - Math.exp(-omega);
    let first = 0;
    let second = 0;
    return signal.map((sample) => {
        first += loss * (sample - first);
        second += loss * (first - second);
        return second;
    });
};

const BUILDERS: Record<BacteriaBody, () => Float64Array> = {
    ceramic: () => shortBody(BODY_MODES.ceramic),
    wood: () => shortBody(BODY_MODES.wood),
    metal: () => shortBody(BODY_MODES.metal),
    spring: springBody,
};

const built = new Map<BacteriaBody, Float64Array>();

export const bodyResponse = (body: BacteriaBody): Float64Array => {
    const known = built.get(body);
    if (known) {
        return known;
    }
    const response = BUILDERS[body]();
    built.set(body, response);
    return response;
};
