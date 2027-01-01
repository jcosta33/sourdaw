import { type DecayEngine } from '../models/DutchOvenDecay';

const BLOCK_FRAMES = 1024;
/** Long enough for the engine's ramps from its constructor values to arrive. */
const PRE_ROLL_SECONDS = 0.5;
const CHUNK_SECONDS = 1;
const CEILING_SECONDS = 60;
/**
 * A chunk 80 dB below everything rendered so far leaves every 60 dB reading
 * inside the window; the band measure carries on any band still sounding.
 */
const SETTLED_CHUNK_ENERGY_RATIO = 1e-8;
/** The first sample this close to the peak, -60 dB, is the first arrival. */
const ARRIVAL_PEAK_RATIO = 1e-3;

export type WetImpulseResponse = {
    left: Float32Array;
    right: Float32Array;
    arrivalFrame: number;
};

type StereoBlock = { left: Float32Array; right: Float32Array };

type RenderWetBlockOptions = {
    memory: WebAssembly.Memory;
    engine: DecayEngine;
    twin: DecayEngine | null;
    output: StereoBlock;
    offset: number;
};

/** The views are valid until the next engine call, which may grow the memory. */
function renderBlock(memory: WebAssembly.Memory, engine: DecayEngine, excitation: number): StereoBlock {
    for (const pointer of [engine.get_left_ptr(), engine.get_right_ptr()]) {
        const input = new Float32Array(memory.buffer, pointer, BLOCK_FRAMES);
        input.fill(0);
        input[0] = excitation;
    }
    engine.process(BLOCK_FRAMES);
    return {
        left: new Float32Array(memory.buffer, engine.get_left_ptr(), BLOCK_FRAMES),
        right: new Float32Array(memory.buffer, engine.get_right_ptr(), BLOCK_FRAMES),
    };
}

/** Whether the engine answered the silence with anything but silence. */
function preRoll(memory: WebAssembly.Memory, engine: DecayEngine, sampleRate: number): boolean {
    let sounded = false;
    for (let frame = 0; frame < PRE_ROLL_SECONDS * sampleRate; frame += BLOCK_FRAMES) {
        const block = renderBlock(memory, engine, 0);
        sounded ||= block.left.some((sample) => sample !== 0) || block.right.some((sample) => sample !== 0);
    }
    return sounded;
}

function subtract(target: Float32Array, offset: number, silence: Float32Array): void {
    for (const [frame, sample] of silence.entries()) {
        target[offset + frame] = (target[offset + frame] ?? 0) - sample;
    }
}

/**
 * Write the block that starts at `offset`: the engine's answer to the impulse,
 * which opens the first block, less the twin's answer to silence.
 */
function renderWetBlock({ memory, engine, twin, output: { left, right }, offset }: RenderWetBlockOptions): void {
    const wet = renderBlock(memory, engine, offset === 0 ? 1 : 0);
    left.set(wet.left, offset);
    right.set(wet.right, offset);
    if (twin) {
        const silence = renderBlock(memory, twin, 0);
        subtract(left, offset, silence.left);
        subtract(right, offset, silence.right);
    }
    // The dry path has no delay: what the mix ramp still lets through lands here.
    if (offset === 0) {
        left[0] = 0;
        right[0] = 0;
    }
}

function sumOfSquares(left: Float32Array, right: Float32Array): number {
    let energy = 0;
    for (const [frame, leftSample] of left.entries()) {
        const rightSample = right[frame] ?? 0;
        energy += leftSample * leftSample + rightSample * rightSample;
    }
    return energy;
}

function findArrivalFrame(left: Float32Array, right: Float32Array): number {
    let peak = 0;
    for (const [frame, sample] of left.entries()) {
        peak = Math.max(peak, Math.abs(sample), Math.abs(right[frame] ?? 0));
    }
    const threshold = peak * ARRIVAL_PEAK_RATIO;
    return left.findIndex((sample, frame) => Math.abs(sample) > threshold || Math.abs(right[frame] ?? 0) > threshold);
}

/**
 * The response of an engine at full wet to a unit impulse on both channels, less
 * its response to silence: whatever an output stage adds of its own accord, such
 * as vintage noise, is in both and is no part of the tail. A silent twin is only
 * built when the pre-roll shows there is something to remove.
 *
 * Runs until a whole chunk has nothing left in it, or to the ceiling.
 */
export function renderWetImpulseResponse(
    memory: WebAssembly.Memory,
    engine: DecayEngine,
    createTwin: () => DecayEngine,
    sampleRate: number
): WetImpulseResponse {
    const twin = preRoll(memory, engine, sampleRate) ? createTwin() : null;
    try {
        if (twin) {
            preRoll(memory, twin, sampleRate);
        }
        const capacity = Math.ceil((CEILING_SECONDS * sampleRate) / BLOCK_FRAMES) * BLOCK_FRAMES;
        const chunkFrames = Math.ceil((CHUNK_SECONDS * sampleRate) / BLOCK_FRAMES) * BLOCK_FRAMES;
        const left = new Float32Array(capacity);
        const right = new Float32Array(capacity);

        let frames = 0;
        let totalEnergy = 0;
        let chunkEnergy = 0;
        while (frames < capacity) {
            renderWetBlock({ memory, engine, twin, output: { left, right }, offset: frames });

            const end = frames + BLOCK_FRAMES;
            const energy = sumOfSquares(left.subarray(frames, end), right.subarray(frames, end));
            if (!Number.isFinite(energy)) {
                throw new TypeError('The reverb answered the impulse with a sample that is not a number');
            }
            totalEnergy += energy;
            chunkEnergy += energy;
            frames = end;

            if (frames % chunkFrames === 0) {
                if (totalEnergy > 0 && chunkEnergy <= totalEnergy * SETTLED_CHUNK_ENERGY_RATIO) {
                    break;
                }
                chunkEnergy = 0;
            }
        }

        if (totalEnergy === 0) {
            throw new Error('The reverb answered the impulse with silence');
        }
        const rendered = { left: left.subarray(0, frames), right: right.subarray(0, frames) };
        return { ...rendered, arrivalFrame: findArrivalFrame(rendered.left, rendered.right) };
    } finally {
        twin?.free();
    }
}
