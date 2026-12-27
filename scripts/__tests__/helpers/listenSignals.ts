/** Deterministic generated signals for the listening analyzer specs. */

export const SAMPLE_RATE = 48000;

export function sine(seconds: number, frequency: number, amplitude: number): Float32Array {
    const length = Math.round(seconds * SAMPLE_RATE);
    return Float32Array.from(
        { length },
        (_, index) => amplitude * Math.sin((2 * Math.PI * frequency * index) / SAMPLE_RATE)
    );
}

/** Uniform noise in [-amplitude, amplitude) from a seeded LCG, so runs are reproducible. */
export function noise(seconds: number, amplitude: number, seed: number): Float32Array {
    let state = seed >>> 0;
    return Float32Array.from({ length: Math.round(seconds * SAMPLE_RATE) }, () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return amplitude * ((state / 0x100000000) * 2 - 1);
    });
}

export function sum(a: Float32Array, b: Float32Array): Float32Array {
    return Float32Array.from(a, (value, index) => value + (b[index] ?? 0));
}

export function scaled(signal: Float32Array, gain: number): Float32Array {
    return Float32Array.from(signal, (value) => value * gain);
}

/** `signal` delayed by `samples` (zero filled), or advanced when negative; same length. */
export function shifted(signal: Float32Array, samples: number): Float32Array {
    return Float32Array.from({ length: signal.length }, (_, index) => signal[index - samples] ?? 0);
}

export function secondsToSample(seconds: number): number {
    return Math.round(seconds * SAMPLE_RATE);
}

/** Copy of `signal` with `[fromSeconds, toSeconds)` overwritten by `value`. */
export function filled(signal: Float32Array, fromSeconds: number, toSeconds: number, value: number): Float32Array {
    const copy = Float32Array.from(signal);
    copy.fill(value, secondsToSample(fromSeconds), secondsToSample(toSeconds));
    return copy;
}

export function rmsDb(signal: Float32Array): number {
    let total = 0;
    for (const value of signal) {
        total += value * value;
    }
    return 10 * Math.log10(total / signal.length);
}
