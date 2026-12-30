import { type FermenterFilterBehaviour, prewarped, radiansPerSample } from './FermenterFilterGain';
import { REFERENCE_SAMPLE_RATE } from './FermenterWaveReference';

/**
 * The two four-stage ladders of `filter.rs`. Both are `1 / ((1 + j x)^4 + feedback)`; they differ in what a
 * stage's `x` is and in which value is fed back. The engine also caps the feedback (Moog at 4, the diode
 * ladder at 17), which is above every critical feedback here and so never changes the result.
 */

/** How far below the critical feedback the response of a self-oscillating ladder is worked out. */
const SHOWN_SHARE_OF_CRITICAL = 0.98;

type Ladder = {
    /** A stage's `x` at an angle on the unit circle. */
    stage: (angle: number) => number;
    /** The feedback path's own transfer at that angle, as its real and imaginary part. */
    feedbackPath: (angle: number) => readonly [number, number];
    /** How far the path lags at that angle. */
    feedbackLag: (angle: number) => number;
};

/** The angle where the loop's phase reaches 180 degrees: the lag grows with the angle, so halving finds it. */
function halfTurnAngle(ladder: Ladder): number {
    let low = 0;
    let high = Math.PI;

    for (let step = 0; step < 48; step += 1) {
        const middle = (low + high) / 2;
        const lag = 4 * Math.atan(ladder.stage(middle)) + ladder.feedbackLag(middle);
        if (lag < Math.PI) {
            low = middle;
        } else {
            high = middle;
        }
    }

    return low;
}

/** The feedback at which the loop keeps itself going. */
function criticalFeedback(ladder: Ladder): number {
    const angle = halfTurnAngle(ladder);
    const x = ladder.stage(angle);
    return (1 + x * x) ** 2 / Math.hypot(...ladder.feedbackPath(angle));
}

function ladderBehaviour(ladder: Ladder, feedback: number): FermenterFilterBehaviour {
    const critical = criticalFeedback(ladder);
    const oscillates = feedback >= critical;
    const shown = oscillates ? SHOWN_SHARE_OF_CRITICAL * critical : feedback;

    return {
        kind: oscillates ? 'selfOscillating' : 'response',
        gain: (frequency) => {
            const angle = radiansPerSample(frequency);
            const x = ladder.stage(angle);
            const [pathReal, pathImaginary] = ladder.feedbackPath(angle);
            const real = 1 - 6 * x ** 2 + x ** 4 + shown * pathReal;
            const imaginary = 4 * x - 4 * x ** 3 + shown * pathImaginary;
            return 1 / Math.hypot(real, imaginary);
        },
    };
}

/**
 * Trapezoidal stages. The feedback is the last stage's stored state, not its fresh output, which adds a path of
 * `1 - j tan(angle / 2)` to the four stages.
 */
export function moogBehaviour(cutoff: number, resonance: number): FermenterFilterBehaviour {
    const warpedCutoff = prewarped(cutoff);
    const ladder: Ladder = {
        stage: (angle) => Math.tan(angle / 2) / warpedCutoff,
        feedbackPath: (angle) => [1, -Math.tan(angle / 2)],
        feedbackLag: (angle) => angle / 2,
    };

    return ladderBehaviour(ladder, resonance);
}

/**
 * The stage takes the pre-warped cutoff itself as its coefficient, which makes it unstable above a quarter of
 * the sample rate. The feedback is the last stage's output one sample earlier.
 */
export function diodeBehaviour(cutoff: number, resonance: number): FermenterFilterBehaviour {
    if (cutoff > REFERENCE_SAMPLE_RATE / 4) {
        return { kind: 'noCurve' };
    }

    const coefficient = prewarped(cutoff);
    const ladder: Ladder = {
        stage: (angle) => (Math.tan(angle / 2) * (1 - coefficient)) / coefficient,
        feedbackPath: (angle) => [Math.cos(angle), -Math.sin(angle)],
        feedbackLag: (angle) => angle,
    };

    return ladderBehaviour(ladder, resonance * 17);
}
