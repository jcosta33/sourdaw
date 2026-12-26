import { readFileSync } from 'node:fs';

import { LevainInstance, initSync } from '../../../src/modules/AudioEngine/wasm/daw_dsp.js';

const SAMPLE_RATE = 48_000;
const SAMPLE_FRAMES = 4_800;
const SINE_HZ = 440;
const CHUNK_FRAMES = 128;
const ATTACK_FRAMES = 2_400; // 50 ms at 48 kHz
const HOLD_FRAMES = 48_000; // 1.0 s at 48 kHz
const RELEASE_FRAMES = 36_000; // 0.75 s at 48 kHz
const SENTINEL = 'LEVAIN_SUSTAIN_NATIVE_WASM_PARITY_JSON:';

const CC64_SEQUENCES = [
    [127, 0],
    [127, 63, 0],
    [127, 63, 1, 0],
    [127, 63, 32, 1, 0],
];

const wasmBytes = readFileSync(new URL('../../../public/wasm/daw-dsp/daw_dsp_bg.wasm', import.meta.url));
const wasm = initSync({ module: new WebAssembly.Module(wasmBytes) });

function buildLoopedSinePcm() {
    const pcm = new Float32Array(SAMPLE_FRAMES);
    for (let frame = 0; frame < SAMPLE_FRAMES; frame++) {
        pcm[frame] = Math.sin((frame / SAMPLE_RATE) * SINE_HZ * 2 * Math.PI) * 0.5;
    }
    return pcm;
}

function createLoopedSineInstance(pcm) {
    const instance = new LevainInstance(SAMPLE_RATE, 8);
    instance.begin_sample_bank('sustain-parity');
    const sampleId = instance.begin_sample(SAMPLE_FRAMES, 1, SAMPLE_RATE);
    if (sampleId === undefined) {
        instance.free();
        throw new Error('WASM Levain begin_sample returned undefined');
    }
    let offset = 0;
    while (offset < pcm.length) {
        const maxFloats = instance.sample_write_floats(sampleId);
        if (maxFloats === 0) {
            instance.free();
            throw new Error(`WASM Levain sample_write_floats returned 0 at offset ${offset}`);
        }
        const chunkFloats = Math.min(maxFloats, pcm.length - offset);
        const ptr = instance.sample_write_ptr(sampleId);
        if (ptr === 0) {
            instance.free();
            throw new Error(`WASM Levain sample_write_ptr returned 0 at offset ${offset}`);
        }
        new Float32Array(wasm.memory.buffer, ptr, chunkFloats).set(pcm.subarray(offset, offset + chunkFloats));
        if (!instance.commit_sample_frames(sampleId, chunkFloats)) {
            instance.free();
            throw new Error(`WASM Levain commit_sample_frames failed at offset ${offset}`);
        }
        offset += chunkFloats;
    }
    if (!instance.seal_sample(sampleId)) {
        instance.free();
        throw new Error('WASM Levain seal_sample failed');
    }
    instance.add_zone(
        0, // zone_id
        sampleId, // sample_id
        0, // articulation_id
        60, // root_note
        0.0, // tune_cents
        0, // lo_key
        127, // hi_key
        0, // lo_vel
        127, // hi_vel
        0, // rr_pos
        1, // rr_len
        0, // mic_id
        false, // is_release
        1, // loop_mode = Forward
        0, // loop_start
        SAMPLE_FRAMES, // loop_end
        0, // loop_crossfade
        0.0, // gain_db
        0.005, // attack
        0.1, // decay
        1.0, // sustain
        0.05 // release
    );
    if (!instance.build_zone_map(1, 1)) {
        instance.free();
        throw new Error('WASM Levain build_zone_map failed');
    }
    if (!instance.commit_sample_bank()) {
        instance.free();
        throw new Error('WASM Levain commit_sample_bank failed');
    }
    return instance;
}

function renderFrames(instance, totalFrames) {
    let remaining = totalFrames;
    let peak = 0;
    let sumSq = 0;
    let finalBlockPeak = 0;
    const blockPeaks = [];

    while (remaining > 0) {
        const chunk = Math.min(remaining, CHUNK_FRAMES);
        const leftPtr = instance.process(chunk);
        const rightPtr = instance.get_right_ptr();
        if (leftPtr === 0 || rightPtr === 0) {
            throw new Error('WASM Levain returned null output pointer');
        }
        const left = new Float32Array(wasm.memory.buffer, leftPtr, chunk);
        const right = new Float32Array(wasm.memory.buffer, rightPtr, chunk);

        let chunkPeak = 0;
        for (let i = 0; i < chunk; i++) {
            const l = left[i];
            const r = right[i];
            if (!Number.isFinite(l) || !Number.isFinite(r)) {
                throw new Error(`WASM Levain produced non-finite sample at offset ${i}`);
            }
            const absMax = Math.max(Math.abs(l), Math.abs(r));
            if (absMax > chunkPeak) {
                chunkPeak = absMax;
            }
            if (absMax > peak) {
                peak = absMax;
            }
            sumSq += l * l;
        }
        blockPeaks.push(chunkPeak);
        finalBlockPeak = chunkPeak;
        remaining -= chunk;
    }

    return {
        peak,
        rms: Math.sqrt(sumSq / totalFrames),
        finalBlockPeak,
        blockPeaks,
    };
}

function runSequence(pcm, sequence) {
    const instance = createLoopedSineInstance(pcm);
    try {
        instance.handle_cc(64, sequence[0]);
        instance.note_on(60, 100);
        const attackRender = renderFrames(instance, ATTACK_FRAMES);

        instance.note_off(60);
        const holdRender = renderFrames(instance, HOLD_FRAMES);
        const activeVoicesAfterHold = instance.active_voices();

        const intermediateActiveVoices = [];
        const intermediateBlockPeaks = [];
        for (let idx = 1; idx < sequence.length - 1; idx++) {
            instance.handle_cc(64, sequence[idx]);
            const stepRender = renderFrames(instance, CHUNK_FRAMES);
            intermediateActiveVoices.push(instance.active_voices());
            intermediateBlockPeaks.push(...stepRender.blockPeaks);
        }

        instance.handle_cc(64, 0);
        const releaseRender = renderFrames(instance, RELEASE_FRAMES);
        const activeVoicesAfterRelease = instance.active_voices();
        const nanFlushCount = instance.get_nan_flush_count();

        return {
            sequence,
            activeVoicesAfterHold,
            holdPeak: holdRender.peak,
            holdRms: holdRender.rms,
            intermediateActiveVoices,
            activeVoicesAfterRelease,
            releasePeak: releaseRender.peak,
            finalBlockPeak: releaseRender.finalBlockPeak,
            nanFlushCount,
            blockPeaks: [
                ...attackRender.blockPeaks,
                ...holdRender.blockPeaks,
                ...intermediateBlockPeaks,
                ...releaseRender.blockPeaks,
            ],
        };
    } finally {
        instance.free();
    }
}

const pcm = buildLoopedSinePcm();
const results = CC64_SEQUENCES.map((seq) => runSequence(pcm, seq));
console.log(`${SENTINEL}${JSON.stringify({ results })}`);
