import { type DecayBand, type DecayLevelDb } from '../models/DutchOvenDecay';

import { type WetImpulseResponse } from './renderWetImpulseResponse';

const SECTIONS = 3;
const THIRD_OCTAVE_Q = 1 / (2 ** (1 / 6) - 2 ** (-1 / 6));
/** Each section is wider, so the cascade is a third of an octave at -3 dB. */
const SECTION_Q = THIRD_OCTAVE_Q * Math.sqrt(2 ** (1 / SECTIONS) - 1);
/**
 * The window's last stretch is filtered but not counted. A filter starting on a
 * tail that is still sounding clicks across every band, which would read as a
 * high band that never stops.
 */
const RUN_IN_SECONDS = 0.5;
const TAIL_SEGMENTS = 8;
/** A last segment 80 dB below the band's total cannot move a 60 dB reading. */
const SETTLED_SEGMENT_ENERGY_RATIO = 1e-8;

/** What the window cut off: its energy, and how it falls from segment to segment. */
type CutTail = { energy: number; ratio: number; segmentFrames: number };

/**
 * Fill `remaining`, which stops short of the response by the filter's run-in,
 * with the band's energy from each frame onward: three band-pass sections per
 * channel, integrated as they go. They run backward in time, so their own
 * ringing falls ahead of each event instead of lengthening the tail behind it.
 * The sections are written out because a loop over state arrays costs several
 * times as much across every band.
 */
function integrateBackward(
    { left, right }: WetImpulseResponse,
    sampleRate: number,
    frequencyHz: number,
    remaining: Float64Array
): void {
    const omega = (2 * Math.PI * frequencyHz) / sampleRate;
    const alpha = Math.sin(omega) / (2 * SECTION_Q);
    const gain = alpha / (1 + alpha);
    const feedback1 = (-2 * Math.cos(omega)) / (1 + alpha);
    const feedback2 = (1 - alpha) / (1 + alpha);
    let [a1, a2, b1, b2, c1, c2] = [0, 0, 0, 0, 0, 0];
    let [d1, d2, e1, e2, f1, f2] = [0, 0, 0, 0, 0, 0];
    let energy = 0;

    for (let frame = left.length - 1; frame >= 0; frame--) {
        const inLeft = left[frame]!;
        const a = gain * inLeft + a1;
        a1 = a2 - feedback1 * a;
        a2 = -gain * inLeft - feedback2 * a;
        const b = gain * a + b1;
        b1 = b2 - feedback1 * b;
        b2 = -gain * a - feedback2 * b;
        const c = gain * b + c1;
        c1 = c2 - feedback1 * c;
        c2 = -gain * b - feedback2 * c;

        const inRight = right[frame]!;
        const d = gain * inRight + d1;
        d1 = d2 - feedback1 * d;
        d2 = -gain * inRight - feedback2 * d;
        const e = gain * d + e1;
        e1 = e2 - feedback1 * e;
        e2 = -gain * d - feedback2 * e;
        const f = gain * e + f1;
        f1 = f2 - feedback1 * f;
        f2 = -gain * e - feedback2 * f;

        if (frame < remaining.length) {
            energy += c * c + f * f;
            remaining[frame] = energy;
        }
    }
}

function estimateCutTail(remaining: Float64Array): CutTail {
    const segmentFrames = Math.floor(remaining.length / TAIL_SEGMENTS);
    const last = remaining[remaining.length - segmentFrames]!;
    if (last <= remaining[0]! * SETTLED_SEGMENT_ENERGY_RATIO) {
        return { energy: 0, ratio: 0, segmentFrames };
    }
    const ratio = last / (remaining[remaining.length - 2 * segmentFrames]! - last);
    const energy = ratio < 1 ? (last * ratio) / (1 - ratio) : Infinity;
    return { energy, ratio, segmentFrames };
}

/** The first frame from which no more than `target` remains. */
function firstFrameAtOrBelow(remaining: Float64Array, target: number): number {
    let low = 0;
    let high = remaining.length;
    while (low < high) {
        const middle = (low + high) >> 1;
        if (remaining[middle]! > target) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    return low;
}

function readSecondsToDrop(
    remaining: Float64Array,
    arrivalFrame: number,
    sampleRate: number
): Record<DecayLevelDb, number> {
    const tail = estimateCutTail(remaining);
    const secondsToDrop = (level: DecayLevelDb): number => {
        if (tail.energy === Infinity) {
            return Infinity;
        }
        const target = (remaining[0]! + tail.energy) * 10 ** (-level / 10);
        const frame =
            target >= tail.energy
                ? firstFrameAtOrBelow(remaining, target - tail.energy)
                : remaining.length + (tail.segmentFrames * Math.log(target / tail.energy)) / Math.log(tail.ratio);
        return Math.max(0, frame - arrivalFrame) / sampleRate;
    };

    return {
        10: secondsToDrop(10),
        20: secondsToDrop(20),
        30: secondsToDrop(30),
        40: secondsToDrop(40),
        50: secondsToDrop(50),
        60: secondsToDrop(60),
    };
}

/**
 * Seconds from the response's first arrival until each third-octave band has
 * each level less than its total energy still to come (Schroeder's backward
 * integration). Where the window ends first, the tail continues at the slope of
 * its last two segments.
 */
export function measureBandDecay(
    response: WetImpulseResponse,
    sampleRate: number,
    frequenciesHz: readonly number[]
): DecayBand[] {
    const remaining = new Float64Array(response.left.length - Math.round(RUN_IN_SECONDS * sampleRate));
    return frequenciesHz.map((frequencyHz) => {
        integrateBackward(response, sampleRate, frequencyHz, remaining);
        return { frequencyHz, secondsToDrop: readSecondsToDrop(remaining, response.arrivalFrame, sampleRate) };
    });
}
