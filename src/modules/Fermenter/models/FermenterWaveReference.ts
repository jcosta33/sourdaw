/**
 * The one note every calculated waveform line is worked out at. Pitch only moves the finest detail of a
 * shape (the wavetable's mip level, the width of the analog corrections), so the played note is not used.
 */
export const REFERENCE_SAMPLE_RATE = 48_000;
export const REFERENCE_FREQUENCY = 110;

/** Each line holds two periods of the reference note from its start. */
export const REFERENCE_SAMPLE_COUNT = Math.ceil((2 * REFERENCE_SAMPLE_RATE) / REFERENCE_FREQUENCY);

export const REFERENCE_PHASE_STEP = Math.fround(REFERENCE_FREQUENCY / REFERENCE_SAMPLE_RATE);

/**
 * The phase of a single oscillator at each sample. The engine advances before it reads, so the first sample
 * is one step in, and it accumulates in single precision, so the rounding drift is part of the shape.
 */
function accumulatePhases(): Float32Array {
    const phases = new Float32Array(REFERENCE_SAMPLE_COUNT);
    let phase = 0;

    for (let index = 0; index < phases.length; index += 1) {
        phase = Math.fround(phase + REFERENCE_PHASE_STEP);
        if (phase >= 1) {
            phase = Math.fround(phase - 1);
        }
        phases[index] = phase;
    }

    return phases;
}

export const REFERENCE_PHASES: Readonly<Float32Array> = accumulatePhases();
