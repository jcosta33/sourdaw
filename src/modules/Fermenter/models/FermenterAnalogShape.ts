import { REFERENCE_PHASE_STEP, REFERENCE_PHASES } from './FermenterWaveReference';

const STEP = REFERENCE_PHASE_STEP;
const TAU = Math.fround(2 * Math.PI);

/** PolyBLEP correction around a jump at phase 0. */
function polyBlep(phase: number): number {
    if (phase < STEP) {
        const after = Math.fround(phase / STEP);
        return Math.fround(2 * after - after * after - 1);
    }
    if (phase > Math.fround(1 - STEP)) {
        const before = Math.fround(Math.fround(phase - 1) / STEP);
        return Math.fround(before * before + 2 * before + 1);
    }
    return 0;
}

/** PolyBLAMP residual, `distance` in samples from a corner. */
function polyBlamp(distance: number): number {
    if (distance >= 2) {
        return 0;
    }
    if (distance > 1) {
        return Math.fround((2 - distance) ** 5 / 120);
    }
    const square = distance * distance;
    const fourth = square * square;
    return Math.fround((fourth * distance) / 40 - fourth / 12 + square / 3 - distance / 2 + 7 / 30);
}

/** Samples between `phase` and `corner`, the short way round the cycle. */
function cornerDistance(phase: number, corner: number): number {
    let delta = Math.fround(phase - corner);
    if (delta > 0.5) {
        delta = Math.fround(delta - 1);
    }
    if (delta < -0.5) {
        delta = Math.fround(delta + 1);
    }
    return Math.abs(Math.fround(delta / STEP));
}

function sine(phase: number): number {
    return Math.sin(Math.fround(TAU * phase));
}

function saw(phase: number): number {
    return Math.fround(2 * phase - 1) - polyBlep(phase);
}

function pulse(phase: number, width: number): number {
    const level = phase < width ? 1 : -1;
    const sinceFall = Math.fround(Math.fround(phase - width) + 1) % 1;
    return Math.fround(level + polyBlep(phase)) - polyBlep(sinceFall);
}

function triangle(phase: number): number {
    const slopeChange = Math.fround(8 * STEP);
    const trivial = Math.fround(4 * Math.abs(phase - 0.5) - 1);
    const roundedPeak = Math.fround(trivial - slopeChange * polyBlamp(cornerDistance(phase, 0)));
    return roundedPeak + slopeChange * polyBlamp(cornerDistance(phase, 0.5));
}

/**
 * Two periods of the virtual analog oscillator. `waveform` follows the engine's order (sine, saw, square,
 * triangle); only the square reads the pulse width.
 */
export function analogShape(waveform: number, pulseWidth: number): Float32Array {
    const width = Math.min(Math.fround(0.95), Math.max(Math.fround(0.05), Math.fround(pulseWidth)));
    const shapes = [sine, saw, (phase: number) => pulse(phase, width), triangle];

    return Float32Array.from(REFERENCE_PHASES, shapes[waveform]);
}
