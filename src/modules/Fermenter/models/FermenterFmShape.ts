import { engineSelector } from './FermenterEngineSelector';
import { type FermenterPatch } from './FermenterPatch';
import { REFERENCE_FREQUENCY, REFERENCE_SAMPLE_COUNT, REFERENCE_SAMPLE_RATE } from './FermenterWaveReference';

export type FermenterFmPatch = Pick<
    FermenterPatch,
    | 'fmAlgorithm'
    | 'fmRatio1'
    | 'fmRatio2'
    | 'fmRatio3'
    | 'fmRatio4'
    | 'fmLevel1'
    | 'fmLevel2'
    | 'fmLevel3'
    | 'fmLevel4'
    | 'fmFeedback'
    | 'fmModAmount'
>;

type Algorithm = {
    /** `[from, to]` operator pairs, counted from 0. */
    routes: readonly (readonly [number, number])[];
    carriers: readonly number[];
    /** Self-feedback the algorithm puts on the fourth operator. */
    fourthFeedback: number;
};

/** `FmEngine::set_algorithm`, in order. */
const ALGORITHMS = [
    {
        routes: [
            [3, 2],
            [2, 1],
            [1, 0],
        ],
        carriers: [0],
        fourthFeedback: 0,
    },
    {
        routes: [
            [1, 0],
            [3, 2],
        ],
        carriers: [0, 2],
        fourthFeedback: 0,
    },
    {
        routes: [
            [2, 0],
            [3, 1],
            [1, 0],
        ],
        carriers: [0],
        fourthFeedback: 0,
    },
    { routes: [], carriers: [0, 1, 2, 3], fourthFeedback: 0 },
    {
        routes: [
            [3, 1],
            [3, 2],
            [1, 0],
            [2, 0],
        ],
        carriers: [0],
        fourthFeedback: 0,
    },
    {
        routes: [
            [2, 1],
            [1, 0],
        ],
        carriers: [0, 3],
        fourthFeedback: 0.5,
    },
    {
        routes: [
            [3, 2],
            [2, 1],
            [1, 0],
        ],
        carriers: [0],
        fourthFeedback: 0.7,
    },
    { routes: [[1, 0]], carriers: [0, 2, 3], fourthFeedback: 0 },
] as const satisfies readonly Algorithm[];

const TAU = Math.fround(2 * Math.PI);

/** A routing weaker than this is skipped by `FmEngine::tick`. */
const SILENT_ROUTE = Math.fround(0.001);

function received(stored: number, lowest: number, highest: number): number {
    return Math.min(Math.fround(highest), Math.max(Math.fround(lowest), Math.fround(stored)));
}

function algorithmAt(index: number): Algorithm {
    return ALGORITHMS[index] ?? ALGORITHMS[0];
}

function numberAt(values: ArrayLike<number>, index: number): number {
    return values[index] ?? 0;
}

/** Two periods of the reference note from note start through the four operators. */
export function fmShape(patch: FermenterFmPatch): Float32Array {
    const algorithm = algorithmAt(engineSelector(patch.fmAlgorithm, ALGORITHMS.length - 1));
    const amount = received(patch.fmModAmount, 0, 10);

    const ratios = [patch.fmRatio1, patch.fmRatio2, patch.fmRatio3, patch.fmRatio4];
    const levels = [patch.fmLevel1, patch.fmLevel2, patch.fmLevel3, patch.fmLevel4];
    const steps = ratios.map((ratio) =>
        Math.fround(Math.fround(REFERENCE_FREQUENCY * received(ratio, 0.1, 32)) / REFERENCE_SAMPLE_RATE)
    );
    const gains = levels.map((level) => received(level, 0, 1));
    // The patch's one feedback control reaches the first operator only.
    const feedback = [received(patch.fmFeedback, 0, 1), 0, 0, Math.fround(algorithm.fourthFeedback)];

    const phases = new Float32Array(4);
    const previous = new Float32Array(4);
    const samples = new Float32Array(REFERENCE_SAMPLE_COUNT);

    for (let index = 0; index < samples.length; index += 1) {
        const outputs = new Float32Array(4);

        // Highest operator first: a modulator is heard in the same sample, and only feedback is delayed.
        for (let operator = 3; operator >= 0; operator -= 1) {
            let modulation = 0;
            for (const [from, to] of algorithm.routes) {
                if (to === operator && Math.abs(amount) > SILENT_ROUTE) {
                    modulation = Math.fround(
                        modulation + Math.fround(Math.fround(numberAt(outputs, from) * amount) * TAU)
                    );
                }
            }

            const self = Math.fround(numberAt(previous, operator) * numberAt(feedback, operator));
            const angle = Math.fround(Math.fround(Math.fround(numberAt(phases, operator) * TAU) + modulation) + self);
            outputs[operator] = Math.fround(Math.sin(angle)) * numberAt(gains, operator);
            previous[operator] = numberAt(outputs, operator);

            let phase = Math.fround(numberAt(phases, operator) + numberAt(steps, operator));
            if (phase >= 1) {
                phase = Math.fround(phase - 1);
            }
            phases[operator] = phase;
        }

        samples[index] = algorithm.carriers.reduce((mix, carrier) => Math.fround(mix + numberAt(outputs, carrier)), 0);
    }

    return samples;
}
