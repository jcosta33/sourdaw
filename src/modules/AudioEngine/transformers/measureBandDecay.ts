import { type DecayBand, type DecayLevelDb } from '../models/DutchOvenDecay';

import { type WetImpulseResponse } from './renderWetImpulseResponse';

const SECTIONS = 3;
const THIRD_OCTAVE_Q = 1 / (2 ** (1 / 6) - 2 ** (-1 / 6));
/** Each section is wider, so the cascade is a third of an octave at -3 dB. */
const SECTION_Q = THIRD_OCTAVE_Q * Math.sqrt(2 ** (1 / SECTIONS) - 1);
const TAIL_SEGMENTS = 8;
/** A last segment 80 dB below the band's total cannot move a 60 dB reading. */
const SETTLED_SEGMENT_ENERGY_RATIO = 1e-8;
/** Less than 0.1 dB from one segment to the next is flat: a slope read from that would make up a time. */
const FLAT_SEGMENT_ENERGY_RATIO = 10 ** (-0.1 / 10);

/** What the window cut off: its energy, and how it falls from segment to segment. */
type CutTail = { energy: number; ratio: number; segmentFrames: number };

/**
 * Fill `remaining` with the band's energy from each frame onward: three
 * band-pass sections per channel, then a backward integration. The sections run
 * forward in time. Run backward they put each event's energy ahead of it, and a
 * band with a sharp onset reads as already 10 dB down when it arrives. Their own
 * ringing is therefore the shortest decay a band can read. They are written out
 * because a loop over state arrays costs several times as much across every band.
 */
function integrateBandEnergy(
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

    for (let frame = 0; frame < left.length; frame++) {
        const inLeft = left[frame] ?? 0;
        const a = gain * inLeft + a1;
        a1 = a2 - feedback1 * a;
        a2 = -gain * inLeft - feedback2 * a;
        const b = gain * a + b1;
        b1 = b2 - feedback1 * b;
        b2 = -gain * a - feedback2 * b;
        const c = gain * b + c1;
        c1 = c2 - feedback1 * c;
        c2 = -gain * b - feedback2 * c;

        const inRight = right[frame] ?? 0;
        const d = gain * inRight + d1;
        d1 = d2 - feedback1 * d;
        d2 = -gain * inRight - feedback2 * d;
        const e = gain * d + e1;
        e1 = e2 - feedback1 * e;
        e2 = -gain * d - feedback2 * e;
        const f = gain * e + f1;
        f1 = f2 - feedback1 * f;
        f2 = -gain * e - feedback2 * f;

        remaining[frame] = c * c + f * f;
    }

    let energy = 0;
    for (let frame = remaining.length - 1; frame >= 0; frame--) {
        energy += remaining[frame] ?? 0;
        remaining[frame] = energy;
    }
}

/** `null` for a tail that is not falling where the window ends. */
function estimateCutTail(remaining: Float64Array): CutTail | null {
    const segmentFrames = Math.floor(remaining.length / TAIL_SEGMENTS);
    const last = remaining[remaining.length - segmentFrames] ?? 0;
    if (last <= (remaining[0] ?? 0) * SETTLED_SEGMENT_ENERGY_RATIO) {
        return { energy: 0, ratio: 0, segmentFrames };
    }
    const ratio = last / ((remaining[remaining.length - 2 * segmentFrames] ?? 0) - last);
    if (ratio >= FLAT_SEGMENT_ENERGY_RATIO) {
        return null;
    }
    return { energy: (last * ratio) / (1 - ratio), ratio, segmentFrames };
}

/** The first frame from which no more than `target` remains. */
function firstFrameAtOrBelow(remaining: Float64Array, target: number): number {
    let low = 0;
    let high = remaining.length;
    while (low < high) {
        const middle = (low + high) >> 1;
        if ((remaining[middle] ?? 0) > target) {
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
): Record<DecayLevelDb, number> | null {
    const tail = estimateCutTail(remaining);
    if (!tail) {
        return null;
    }
    const cutTail = tail;
    const totalEnergy = (remaining[0] ?? 0) + cutTail.energy;

    /** The first frame from which no more than `target` remains, past the window's end if need be. */
    function frameLeaving(target: number): number {
        if (target >= cutTail.energy) {
            return firstFrameAtOrBelow(remaining, target - cutTail.energy);
        }
        return remaining.length + (cutTail.segmentFrames * Math.log(target / cutTail.energy)) / Math.log(cutTail.ratio);
    }

    function secondsToDrop(level: DecayLevelDb): number {
        const frame = frameLeaving(totalEnergy * 10 ** (-level / 10));
        return Math.max(0, frame - arrivalFrame) / sampleRate;
    }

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
    const remaining = new Float64Array(response.left.length);
    return frequenciesHz.map((frequencyHz) => {
        integrateBandEnergy(response, sampleRate, frequencyHz, remaining);
        return { frequencyHz, secondsToDrop: readSecondsToDrop(remaining, response.arrivalFrame, sampleRate) };
    });
}
