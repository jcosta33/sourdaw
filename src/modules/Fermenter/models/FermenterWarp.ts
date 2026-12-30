import { engineSelector } from './FermenterEngineSelector';

const TAU = Math.fround(2 * Math.PI);

/** The engine leaves the sample untouched at or below this amount (`Voice::render`, `SpectralWarp::process`). */
const SILENT_AMOUNT = Math.fround(0.001);

type SampleWarp = (input: number, phase: number) => number;

function sync(amount: number): SampleWarp {
    const ratio = Math.fround(1 + Math.fround(amount * 7));
    const dry = Math.fround(1 - amount);
    return (input, phase) => {
        const synced = Math.fround(Math.sin(Math.fround((Math.fround(phase * ratio) % 1) * TAU)));
        return Math.fround(input * dry) + Math.fround(synced * amount);
    };
}

/**
 * Sample-and-hold with fewer levels. The hold counter is the engine's own state: it keeps running from one
 * call to the next, so the warp returned here must be fed every sample in order.
 */
function quantize(amount: number): SampleWarp {
    const holdLength = Math.fround(1 + Math.fround(amount * 31));
    const bits = Math.fround(2 + Math.fround(Math.fround(1 - amount) * 14));
    const levels = Math.fround(2 ** bits);
    let counter = 0;
    let held = 0;

    return (input) => {
        counter += 1;
        if (counter >= holdLength) {
            counter = 0;
            const scaled = Math.fround(input * levels);
            // Rust rounds halves away from zero; `Math.round` alone rounds them upwards.
            held = Math.fround((Math.sign(scaled) * Math.round(Math.abs(scaled))) / levels);
        }
        return held;
    };
}

function squeeze(amount: number): SampleWarp {
    const bias = Math.fround(Math.fround(amount * 2) - 1);
    return (input) => {
        const shifted = Math.fround(input + bias);
        const square = Math.fround(shifted * shifted);
        const numerator = Math.fround(shifted * Math.fround(27 + square));
        return numerator / Math.fround(27 + Math.fround(9 * square));
    };
}

function bend(amount: number): SampleWarp {
    const power = Math.fround(1 + Math.fround(amount * 3));
    return (input) => (input >= 0 ? 1 : -1) * Math.abs(input) ** power;
}

function formant(amount: number): SampleWarp {
    const ratio = Math.fround(2 + Math.fround(amount * 10));
    return (input, phase) => {
        const comb = Math.fround(Math.cos(Math.fround(Math.fround(phase * ratio) * TAU)));
        return input * Math.fround(1 + Math.fround(Math.fround(comb * amount) * 0.5));
    };
}

function fold(amount: number): SampleWarp {
    const threshold = Math.fround(1 - Math.fround(amount * Math.fround(0.8)));
    const gain = Math.fround(1 + Math.fround(amount * 4));
    return (input) => {
        let folded = Math.fround(input * gain);
        for (let pass = 0; pass < 4; pass += 1) {
            if (folded > threshold) {
                folded = Math.fround(Math.fround(2 * threshold) - folded);
            } else if (folded < -threshold) {
                folded = Math.fround(Math.fround(-2 * threshold) - folded);
            }
        }
        return folded;
    };
}

/** Indexed by the engine's `warp_mode`; mode 0 is off. */
const WARPS: readonly (((amount: number) => SampleWarp) | null)[] = [
    null,
    sync,
    quantize,
    squeeze,
    bend,
    formant,
    fold,
];

/**
 * The warp the engine applies for a stored mode and amount, both as it receives them, or null where it leaves
 * the sample untouched.
 */
export function appliedWarp(mode: number, amount: number): { mode: number; amount: number } | null {
    const choice = engineSelector(mode, WARPS.length - 1);
    const received = Math.min(1, Math.max(0, Math.fround(amount)));
    return choice > 0 && received > SILENT_AMOUNT ? { mode: choice, amount: received } : null;
}

/**
 * The oscillator samples as the voice hears them after the warp. `phases` is the phase the engine hands the
 * warp at each sample, which is not always the phase of the oscillator that made the sample.
 */
export function warpShape(
    samples: Readonly<Float32Array>,
    phases: Readonly<Float32Array>,
    mode: number,
    amount: number
): Float32Array {
    const applied = appliedWarp(mode, amount);
    const createWarp = applied ? WARPS[applied.mode] : null;
    if (!applied || !createWarp) {
        return Float32Array.from(samples);
    }

    const warp = createWarp(applied.amount);
    return Float32Array.from(samples, (sample, index) => {
        // The voice runs one warp over left then right and filters their mean, so a warp with state
        // advances twice per sample.
        const phase = phases[index] ?? 0;
        const left = warp(sample, phase);
        const right = warp(sample, phase);
        return Math.fround(left + right) * 0.5;
    });
}
