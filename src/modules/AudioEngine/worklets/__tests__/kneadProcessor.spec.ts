import { describe, it, expect, vi, beforeEach } from 'vitest';

import { LATENCY_REPORT_MESSAGE_TYPE, REPORT_LATENCY_MESSAGE_TYPE } from '../../models/OfflineLatencyReport';

// --- Worklet global scope shims -------------------------------------------
// The processor module runs in AudioWorklet global scope, which provides
// AudioWorkletProcessor, registerProcessor and `sampleRate`. Provide them so
// the real module can be imported and self-register.
const registry = new Map<string, new (...args: unknown[]) => AudioWorkletProcessorLike>();
const postedMessages: unknown[] = [];

class AudioWorkletProcessorShim {
    port = {
        onmessage: null as ((event: { data: unknown }) => void) | null,
        postMessage: vi.fn((msg: unknown) => {
            postedMessages.push(msg);
        }),
    };
}

type AudioWorkletProcessorLike = {
    port: {
        onmessage: ((event: { data: unknown }) => void) | null;
        postMessage: (msg: unknown) => void;
    };
    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
    _faulted: boolean;
};

// Each channel has its own 128-frame window in the mock WASM heap.
const IN_RIGHT_PTR = 512;
const OUT_LEFT_PTR = 1024;
const OUT_RIGHT_PTR = 1536;
const FRAMES = 128;

vi.stubGlobal('AudioWorkletProcessor', AudioWorkletProcessorShim);
vi.stubGlobal('registerProcessor', (name: string, proc: new (...args: unknown[]) => AudioWorkletProcessorLike) => {
    registry.set(name, proc);
});
vi.stubGlobal('sampleRate', 48000);
vi.stubGlobal('currentFrame', 0);

// --- WASM module mock ------------------------------------------------------
// Captures every shift handed to the WASM instance so the test can assert the
// value the worklet computed for a given transport + blob state.
// `legacyBinary` simulates an older committed wasm glue that lacks
// set_shift_semitones / get_right_ptr.
const shiftCalls: number[] = [];
/** Retune speeds handed to the WASM instance, one entry per engine-fed quantum. */
const retuneSpeedCalls: number[] = [];
/** Formant-preservation flags handed to the WASM instance, same cadence. */
const formantPreserveCalls: boolean[] = [];
/** Frame counts handed to the WASM instance — one entry per engine-fed quantum. */
const processCalls: number[] = [];
let legacyBinary = false;
// When true the engine's latency is derived from the shifts it has received.
let latencyFollowsShifts = false;
const WASM_HEAP = new ArrayBuffer(8192);

/** Fill the mock heap with a per-index ramp so every window has distinct content. */
function seedHeapRamp(): void {
    const floats = new Float32Array(WASM_HEAP);
    for (let index = 0; index < floats.length; index++) {
        floats[index] = index * 1.5 + 1;
    }
}

/** Read a wasm output window straight out of the heap, as the processor sees it. */
function heapWindow(byteOffset: number): number[] {
    return Array.from(new Float32Array(WASM_HEAP, byteOffset, FRAMES));
}

// The engine's real group delay: yin_cfg.frame_size (2048) minus one, measured
// bit-exactly.
const KNEAD_LATENCY_SAMPLES = 2047;

class KneadInstanceMock {
    set_shift_semitones(value: number): void {
        shiftCalls.push(value);
    }
    set_retune_speed_ms(value: number): void {
        retuneSpeedCalls.push(value);
    }
    set_formant_preserve(value: boolean): void {
        formantPreserveCalls.push(value);
    }
    get_input_left_ptr(): number {
        return 0;
    }
    get_input_right_ptr(): number {
        return IN_RIGHT_PTR;
    }
    process(frames: number): number {
        processCalls.push(frames);
        return OUT_LEFT_PTR;
    }
    get_right_ptr(): number {
        return OUT_RIGHT_PTR;
    }
    get_latency_samples(): number {
        return latencyFollowsShifts ? 10 + shiftCalls.length : KNEAD_LATENCY_SAMPLES;
    }
}

// Models a binary predating only the two *feature-detected* exports
// (set_shift_semitones / get_right_ptr). get_latency_samples is declared
// non-optionally by the committed glue, so it is present here.
class KneadInstanceLegacyMock {
    get_input_left_ptr(): number {
        return 0;
    }
    get_input_right_ptr(): number {
        return IN_RIGHT_PTR;
    }
    process(frames: number): number {
        processCalls.push(frames);
        return OUT_LEFT_PTR;
    }
    get_latency_samples(): number {
        return KNEAD_LATENCY_SAMPLES;
    }
}

vi.mock('../../wasm/daw_dsp.js', () => ({
    initSync: vi.fn(() => ({ memory: { buffer: WASM_HEAP } })),
    // Plain function (not vi.fn) so `new KneadInstance(...)` works; the
    // returned object overrides the fresh `this`.
    KneadInstance: function () {
        return legacyBinary ? new KneadInstanceLegacyMock() : new KneadInstanceMock();
    } as unknown as typeof KneadInstanceMock,
}));

const MINIMAL_WASM_MODULE = new WebAssembly.Module(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));

// Transport SAB layout mirrored from the processor.
const TRANSPORT_BEAT_F64 = 0;
const TRANSPORT_TEMPO_F64 = 1;
const TRANSPORT_IS_PLAYING_F64 = 5;
const TRANSPORT_POSITION_SECONDS_F64 = 8;

/**
 * `positionSeconds` is the song position the tempo-map owner integrated for
 * this beat. It defaults to the flat-tempo value so a case with no tempo change
 * states one number rather than two that have to be kept consistent by hand.
 */
function makePlayingTransport(beat: number, tempo: number, positionSeconds = (beat / tempo) * 60): SharedArrayBuffer {
    // 16 f64 slots is comfortably past Int32 seq index 14 (bytes 56-60).
    const sab = new SharedArrayBuffer(16 * 8);
    const f64 = new Float64Array(sab);
    f64[TRANSPORT_BEAT_F64] = beat;
    f64[TRANSPORT_TEMPO_F64] = tempo;
    f64[TRANSPORT_IS_PLAYING_F64] = 1; // playing
    f64[TRANSPORT_POSITION_SECONDS_F64] = positionSeconds;
    // Seq counter (Int32 index 14) is left at 0 (even, unchanged) so the
    // seqlock read succeeds on the first attempt.
    return sab;
}

async function loadProcessor(): Promise<AudioWorkletProcessorLike> {
    await import('../kneadProcessor');
    const Ctor = registry.get('knead-processor');
    if (!Ctor) {
        throw new Error('knead-processor was not registered');
    }
    return new Ctor({ processorOptions: { wasmModule: MINIMAL_WASM_MODULE } });
}

function sendMessage(proc: AudioWorkletProcessorLike, data: unknown): void {
    proc.port.onmessage?.({ data });
}

describe('KneadProcessor pitch-shift computation', () => {
    beforeEach(() => {
        shiftCalls.length = 0;
        retuneSpeedCalls.length = 0;
        formantPreserveCalls.length = 0;
        processCalls.length = 0;
        postedMessages.length = 0;
        legacyBinary = false;
    });

    it('ignores a duplicate init after becoming ready', async () => {
        const proc = await loadProcessor();
        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        postedMessages.length = 0;

        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });

        expect(postedMessages).toEqual([]);
        expect(proc._faulted).toBe(false);
    });

    // The ready handshake is the only channel by which Knead's delay reaches PDC:
    // the Knead descriptor reads `latency` off it and calls its collaborators'
    // `reportLatency`. A bare `{ type: 'ready' }` would leave that report at
    // zero, making the delay invisible to compensation.
    it('carries the instance group delay on the ready handshake so PDC can compensate it', async () => {
        const proc = await loadProcessor();
        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });

        expect(postedMessages).toEqual([{ type: 'ready', latency: KNEAD_LATENCY_SAMPLES }]);
    });

    it('feeds a finite shift to the WASM instance when both pitch centers are present', async () => {
        const proc = await loadProcessor();
        const transportSAB = makePlayingTransport(2, 120);
        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE, transportSAB });

        sendMessage(proc, {
            type: 'update-state',
            clips: {
                c1: {
                    startBeat: 0,
                    endBeat: 4,
                    startSeconds: 0,
                    blobs: [
                        {
                            startTime: 0,
                            endTime: 10,
                            pitchCenterCents: 6200,
                            originalPitchCenterCents: 6000,
                        },
                    ],
                },
            },
        });

        const input = [new Float32Array(128)];
        const output = [new Float32Array(128), new Float32Array(128)];
        proc.process([input], [output]);

        // (6200 - 6000) / 100 == 2 semitones.
        expect(shiftCalls.at(-1)).toBe(2);
    });

    /**
     * `retuneSpeedMs` and `formantPreserve` ride the same `syncKneadState`
     * payload the blobs do. Without forwarding them both sliders would be inert
     * no matter what the panel said.
     */
    it('forwards the clip retune speed and formant flag to the WASM instance', async () => {
        const proc = await loadProcessor();
        const transportSAB = makePlayingTransport(2, 120);
        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE, transportSAB });

        sendMessage(proc, {
            type: 'update-state',
            clips: {
                c1: {
                    startBeat: 0,
                    endBeat: 4,
                    startSeconds: 0,
                    retuneSpeedMs: 140,
                    formantPreserve: false,
                    blobs: [{ startTime: 0, endTime: 10, pitchCenterCents: 6200, originalPitchCenterCents: 6000 }],
                },
            },
        });

        const input = [new Float32Array(128)];
        const output = [new Float32Array(128), new Float32Array(128)];
        proc.process([input], [output]);

        expect(retuneSpeedCalls.at(-1)).toBe(140);
        expect(formantPreserveCalls.at(-1)).toBe(false);
    });

    /**
     * A clip record persisted before these fields existed carries neither, and
     * a bare read would hand the engine `undefined` — which crosses the wasm
     * boundary as 0 for the number and `false` for the flag, i.e. a snap and a
     * dropped formant correction on every reloaded project. The fallbacks are
     * the panel's own `?? 25` / `?? true`.
     */
    it('falls back to the panel defaults for a clip persisted without the two fields', async () => {
        const proc = await loadProcessor();
        const transportSAB = makePlayingTransport(2, 120);
        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE, transportSAB });

        sendMessage(proc, {
            type: 'update-state',
            clips: {
                c1: {
                    startBeat: 0,
                    endBeat: 4,
                    startSeconds: 0,
                    blobs: [{ startTime: 0, endTime: 10, pitchCenterCents: 6200, originalPitchCenterCents: 6000 }],
                },
            },
        });

        const input = [new Float32Array(128)];
        const output = [new Float32Array(128), new Float32Array(128)];
        proc.process([input], [output]);

        expect(retuneSpeedCalls.at(-1)).toBe(25);
        expect(formantPreserveCalls.at(-1)).toBe(true);
    });

    /**
     * A non-finite retune speed in the payload must not reach the engine,
     * where it would be fed to `exp()` and poison every subsequent glide step
     * into NaN — silencing the track rather than mistiming it.
     */
    it('refuses a non-finite retune speed and keeps the default', async () => {
        const proc = await loadProcessor();
        const transportSAB = makePlayingTransport(2, 120);
        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE, transportSAB });

        sendMessage(proc, {
            type: 'update-state',
            clips: {
                c1: {
                    startBeat: 0,
                    endBeat: 4,
                    startSeconds: 0,
                    retuneSpeedMs: Number.NaN,
                    blobs: [{ startTime: 0, endTime: 10, pitchCenterCents: 6200, originalPitchCenterCents: 6000 }],
                },
            },
        });

        const input = [new Float32Array(128)];
        const output = [new Float32Array(128), new Float32Array(128)];
        proc.process([input], [output]);

        expect(retuneSpeedCalls.at(-1)).toBe(25);
    });

    it('does not produce a NaN shift when originalPitchCenterCents is missing after a project reload', async () => {
        const proc = await loadProcessor();

        const transportSAB = makePlayingTransport(2, 120);
        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE, transportSAB });

        // A blob rehydrated from the persisted (narrow) schema has no
        // originalPitchCenterCents — exactly the post-CRDT-round-trip shape.
        sendMessage(proc, {
            type: 'update-state',
            clips: {
                c1: {
                    startBeat: 0,
                    endBeat: 4,
                    startSeconds: 0,
                    blobs: [
                        {
                            startTime: 0,
                            endTime: 10,
                            pitchCenterCents: 6200,
                            // originalPitchCenterCents intentionally absent
                        },
                    ],
                },
            },
        });

        const input = [new Float32Array(128)];
        const output = [new Float32Array(128), new Float32Array(128)];
        proc.process([input], [output]);

        const lastShift = shiftCalls.at(-1);
        expect(lastShift).not.toBeNaN();
        // Missing original is treated as the current center → zero shift.
        expect(lastShift).toBe(0);
    });

    it('reuses the WASM-memory typed-array views across render quanta (no per-block allocation)', async () => {
        const proc = await loadProcessor();
        const transportSAB = makePlayingTransport(2, 120);
        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE, transportSAB });
        sendMessage(proc, {
            type: 'update-state',
            clips: {
                c1: {
                    startBeat: 0,
                    endBeat: 4,
                    startSeconds: 0,
                    blobs: [{ startTime: 0, endTime: 10, pitchCenterCents: 6200, originalPitchCenterCents: 6000 }],
                },
            },
        });

        const input = [new Float32Array(FRAMES), new Float32Array(FRAMES)];
        const output = [new Float32Array(FRAMES), new Float32Array(FRAMES)];

        // First render quantum builds the four views (in L/R, out L/R).
        proc.process([input], [output]);

        // Steady state: same buffer, same pointers, same frame count. Every view
        // must be served from cache — a fresh `new Float32Array(memory, ...)` here
        // is a heap allocation on the audio thread, ~344 times a second per device.
        // Counting constructions asserts the property directly rather than through
        // the identity of a private field.
        const RealFloat32Array = globalThis.Float32Array;
        let constructions = 0;
        const CountingFloat32Array = new Proxy(RealFloat32Array, {
            construct(target, args: ConstructorParameters<typeof Float32Array>) {
                constructions++;
                return new target(...args);
            },
        });
        vi.stubGlobal('Float32Array', CountingFloat32Array);
        try {
            proc.process([input], [output]);
            proc.process([input], [output]);
        } finally {
            vi.stubGlobal('Float32Array', RealFloat32Array);
        }

        expect(constructions).toBe(0);
    });

    it('routes the right output channel from get_right_ptr when the binary exposes it', async () => {
        const proc = await loadProcessor();
        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });

        seedHeapRamp();
        const input = [new Float32Array(FRAMES), new Float32Array(FRAMES)];
        const leftOut = new Float32Array(FRAMES);
        const rightOut = new Float32Array(FRAMES);
        proc.process([input], [[leftOut, rightOut]]);

        // Mock layout: process() returns OUT_LEFT_PTR and get_right_ptr() returns OUT_RIGHT_PTR. Each output
        // channel must carry its own wasm window, read back out of the heap as it
        // stands after the call.
        const expectedLeft = heapWindow(OUT_LEFT_PTR);
        const expectedRight = heapWindow(OUT_RIGHT_PTR);
        // Guard the guard: if the two windows held the same samples, a right
        // channel sourced from the left pointer would pass this test.
        expect(expectedLeft).not.toEqual(expectedRight);
        expect(Array.from(leftOut)).toEqual(expectedLeft);
        expect(Array.from(rightOut)).toEqual(expectedRight);
    });

    it('keeps processing without faulting on a legacy binary that lacks the shift/right exports', async () => {
        legacyBinary = true;
        const proc = await loadProcessor();
        const transportSAB = makePlayingTransport(2, 120);
        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE, transportSAB });
        sendMessage(proc, {
            type: 'update-state',
            clips: {
                c1: {
                    startBeat: 0,
                    endBeat: 4,
                    startSeconds: 0,
                    blobs: [{ startTime: 0, endTime: 10, pitchCenterCents: 6200, originalPitchCenterCents: 6000 }],
                },
            },
        });

        seedHeapRamp();
        const input = [new Float32Array(FRAMES), new Float32Array(FRAMES)];
        const leftOut = new Float32Array(FRAMES);
        const rightOut = new Float32Array(FRAMES);

        // Without the feature detection this would throw TypeError and fault into
        // permanent passthrough; it must keep processing every quantum.
        proc.process([input], [[leftOut, rightOut]]);
        proc.process([input], [[leftOut, rightOut]]);

        expect(proc._faulted).toBe(false);
        expect(shiftCalls).toHaveLength(0);
        // No get_right_ptr on a legacy binary: the right output mirrors the left
        // result window rather than reading an undefined pointer.
        const expectedLeft = heapWindow(OUT_LEFT_PTR);
        expect(Array.from(leftOut)).toEqual(expectedLeft);
        expect(Array.from(rightOut)).toEqual(expectedLeft);
        const errorMessages = postedMessages.filter(
            (msg) => typeof msg === 'object' && msg !== null && 'type' in msg && msg.type === 'error'
        );
        expect(errorMessages).toHaveLength(0);
    });
});

describe('KneadProcessor message handling & process guards', () => {
    beforeEach(() => {
        shiftCalls.length = 0;
        retuneSpeedCalls.length = 0;
        formantPreserveCalls.length = 0;
        processCalls.length = 0;
        postedMessages.length = 0;
        legacyBinary = false;
        latencyFollowsShifts = false;
        vi.stubGlobal('currentFrame', 0);
    });

    it('answers a report-latency request with null before an engine exists', async () => {
        const proc = await loadProcessor();

        sendMessage(proc, { type: REPORT_LATENCY_MESSAGE_TYPE });

        expect(postedMessages).toEqual([{ type: LATENCY_REPORT_MESSAGE_TYPE, latency: null }]);
    });

    it('answers a report-latency request with null once the processor has faulted', async () => {
        const proc = await loadProcessor();
        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        sendMessage(proc, {
            get type(): string {
                throw new Error('wasm trap');
            },
        });
        postedMessages.length = 0;

        sendMessage(proc, { type: REPORT_LATENCY_MESSAGE_TYPE });

        expect(postedMessages).toEqual([{ type: LATENCY_REPORT_MESSAGE_TYPE, latency: null }]);
    });

    it('answers a report-latency request with the latency the earlier params left behind', async () => {
        const proc = await loadProcessor();
        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        latencyFollowsShifts = true;
        sendMessage(proc, { type: 'param', name: 'shift_semitones', value: 3 });
        sendMessage(proc, { type: 'param', name: 'shift_semitones', value: -2 });
        postedMessages.length = 0;

        sendMessage(proc, { type: REPORT_LATENCY_MESSAGE_TYPE });

        expect(shiftCalls).toEqual([3, -2]);
        expect(postedMessages).toEqual([{ type: LATENCY_REPORT_MESSAGE_TYPE, latency: 12 }]);
    });

    it('forwards shift_semitones param to the instance and ignores other param names before init', async () => {
        const proc = await loadProcessor();
        sendMessage(proc, { type: 'param', name: 'shift_semitones', value: 7 });
        expect(shiftCalls).toEqual([]);

        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        sendMessage(proc, { type: 'param', name: 'shift_semitones', value: 3 });
        expect(shiftCalls).toEqual([3]);
        const before = shiftCalls.length;
        sendMessage(proc, { type: 'param', name: 'somethingElse', value: 1 });
        expect(shiftCalls.length).toBe(before);
    });

    it('passthrough-copies when not ready (input && output present) and returns early with no input', async () => {
        const proc = await loadProcessor();
        const output = [new Float32Array(4).fill(0), new Float32Array(4).fill(0)];
        proc.process([[new Float32Array([0.1, 0.2, 0.3, 0.4])], []], [output]);
        expect(Array.from(output[0]!)).toEqual([0.1, 0.2, 0.3, 0.4].map((v) => new Float32Array([v])[0]));

        const output2 = [new Float32Array(4).fill(9), new Float32Array(4).fill(9)];
        proc.process([], [output2]);
        expect(Array.from(output2[0]!)).toEqual([9, 9, 9, 9]);
    });

    it('feeds silence and emits the held output when input channels disappear', async () => {
        const proc = await loadProcessor();
        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        const frames = 64;
        const heap = new Float32Array(WASM_HEAP);
        heap.fill(0.75, 0, frames);
        heap.fill(-0.5, IN_RIGHT_PTR / 4, IN_RIGHT_PTR / 4 + frames);
        heap.fill(0.25, OUT_LEFT_PTR / 4, OUT_LEFT_PTR / 4 + frames);
        heap.fill(-0.25, OUT_RIGHT_PTR / 4, OUT_RIGHT_PTR / 4 + frames);
        const leftOut = new Float32Array(frames);
        const rightOut = new Float32Array(frames);

        proc.process([[]], [[leftOut, rightOut]]);

        expect(processCalls).toEqual([frames]);
        expect(Array.from(heap.subarray(0, frames))).toEqual(Array(frames).fill(0));
        expect(Array.from(heap.subarray(IN_RIGHT_PTR / 4, IN_RIGHT_PTR / 4 + frames))).toEqual(Array(frames).fill(0));
        expect(Array.from(leftOut)).toEqual(Array(frames).fill(0.25));
        expect(Array.from(rightOut)).toEqual(Array(frames).fill(-0.25));
    });

    it('ignores a malformed nonempty input without a left channel', async () => {
        const proc = await loadProcessor();
        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        const output = [new Float32Array(4).fill(9), new Float32Array(4).fill(9)];

        const input: Float32Array[] = [];
        input.length = 1;
        proc.process([input], [output]);

        expect(processCalls).toEqual([]);
        expect(Array.from(output[0]!)).toEqual([9, 9, 9, 9]);
    });

    it('mirrors connected mono and preserves distinct stereo inputs', async () => {
        const proc = await loadProcessor();
        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        const left = new Float32Array(4).fill(0.5);
        const right = new Float32Array(4).fill(-0.25);
        const output = [new Float32Array(4), new Float32Array(4)];

        proc.process([[left]], [output]);
        expect(Array.from(new Float32Array(WASM_HEAP, IN_RIGHT_PTR, 4))).toEqual(Array.from(left));

        proc.process([[left, right]], [output]);
        expect(Array.from(new Float32Array(WASM_HEAP, 0, 4))).toEqual(Array.from(left));
        expect(Array.from(new Float32Array(WASM_HEAP, IN_RIGHT_PTR, 4))).toEqual(Array.from(right));
    });

    it('computes zero shift when transport is not playing', async () => {
        const proc = await loadProcessor();
        // Transport SAB left at defaults → isPlaying (slot 5) = 0 → not playing.
        const sab = new SharedArrayBuffer(16 * 8);
        const f64 = new Float64Array(sab);
        f64[TRANSPORT_BEAT_F64] = 2;
        f64[TRANSPORT_TEMPO_F64] = 120;
        f64[TRANSPORT_IS_PLAYING_F64] = 0; // stopped
        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE, transportSAB: sab });
        sendMessage(proc, {
            type: 'update-state',
            clips: {
                c1: {
                    startBeat: 0,
                    endBeat: 4,
                    startSeconds: 0,
                    blobs: [{ startTime: 0, endTime: 10, pitchCenterCents: 6200, originalPitchCenterCents: 6000 }],
                },
            },
        });
        proc.process(
            [[new Float32Array(128)], [new Float32Array(128)]],
            [[new Float32Array(128), new Float32Array(128)]]
        );
        // Not playing → no clip lookup → shift stays 0.
        expect(shiftCalls.at(-1)).toBe(0);
    });

    it('computes zero shift when the playhead is outside every clip range', async () => {
        const proc = await loadProcessor();
        const transportSAB = makePlayingTransport(99, 120); // beat 9, outside clip [0,4]
        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE, transportSAB });
        sendMessage(proc, {
            type: 'update-state',
            clips: {
                c1: {
                    startBeat: 0,
                    endBeat: 4,
                    startSeconds: 0,
                    blobs: [{ startTime: 0, endTime: 10, pitchCenterCents: 6200, originalPitchCenterCents: 6000 }],
                },
            },
        });
        proc.process(
            [[new Float32Array(128)], [new Float32Array(128)]],
            [[new Float32Array(128), new Float32Array(128)]]
        );
        expect(shiftCalls.at(-1)).toBe(0);
    });

    it('computes zero shift when the active clip has no blob at the playhead', async () => {
        const proc = await loadProcessor();
        const transportSAB = makePlayingTransport(2, 120); // inside clip range
        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE, transportSAB });
        // Blob window [1000, 2000]s — playhead (beat 2 @120bpm = 1s) is before it.
        sendMessage(proc, {
            type: 'update-state',
            clips: {
                c1: {
                    startBeat: 0,
                    endBeat: 4,
                    startSeconds: 0,
                    blobs: [{ startTime: 1000, endTime: 2000, pitchCenterCents: 6200, originalPitchCenterCents: 6000 }],
                },
            },
        });
        proc.process(
            [[new Float32Array(128)], [new Float32Array(128)]],
            [[new Float32Array(128), new Float32Array(128)]]
        );
        expect(shiftCalls.at(-1)).toBe(0);
    });

    /**
     * A 16-beat clip at 120 BPM with a change to 60 BPM at beat 8: the transport
     * spends 4 s reaching beat 8 and another 4 s reaching beat 12, so beat 12 is
     * 8.0 s into the clip's audio. Dividing the beat by the tempo in force
     * instead reads 12.0 s and corrects a syllable four seconds further on.
     *
     * `startSeconds` and the SAB's song-seconds field are both integrated
     * through the tempo map on the main thread, which is the only side that
     * holds it; the processor subtracts them and never divides by a tempo.
     */
    const TEMPO_CHANGE_BLOBS = [
        { startTime: 1.5, endTime: 2.5, pitchCenterCents: 6200, originalPitchCenterCents: 6000 },
        { startTime: 5.5, endTime: 6.5, pitchCenterCents: 6400, originalPitchCenterCents: 6000 },
        { startTime: 7.5, endTime: 8.5, pitchCenterCents: 6100, originalPitchCenterCents: 6000 },
        { startTime: 11.5, endTime: 12.5, pitchCenterCents: 6300, originalPitchCenterCents: 6000 },
    ];

    function renderQuantum(proc: AudioWorkletProcessorLike): void {
        proc.process([[new Float32Array(FRAMES)]], [[new Float32Array(FRAMES), new Float32Array(FRAMES)]]);
    }

    it('selects the blob at the tempo-map clip time after a tempo change, not the flat-tempo one', async () => {
        const proc = await loadProcessor();
        // Beat 12 under 120 -> 60 BPM at beat 8: 4 s + 4 s = 8.0 s of song time.
        const transportSAB = makePlayingTransport(12, 60, 8);
        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE, transportSAB });

        sendMessage(proc, {
            type: 'update-state',
            clips: { c1: { startBeat: 0, endBeat: 16, startSeconds: 0, blobs: TEMPO_CHANGE_BLOBS } },
        });

        renderQuantum(proc);

        // The blob covering 8.0 s is +1 semitone; the flat conversion's 12.0 s
        // lands on the +3 one.
        expect(shiftCalls.at(-1)).toBe(1);
    });

    it('keeps the blob selection it already had at a beat before the tempo change', async () => {
        const proc = await loadProcessor();
        // Beat 4 is still inside the 120 BPM stretch: 2.0 s either way.
        const transportSAB = makePlayingTransport(4, 120, 2);
        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE, transportSAB });

        sendMessage(proc, {
            type: 'update-state',
            clips: { c1: { startBeat: 0, endBeat: 16, startSeconds: 0, blobs: TEMPO_CHANGE_BLOBS } },
        });

        renderQuantum(proc);

        expect(shiftCalls.at(-1)).toBe(2);
    });

    /**
     * A clip whose start beat sits on the other side of the tempo change from
     * the playhead. Its anchor is integrated through the map as well, so the
     * subtraction stays in clip time: beat 4 is 2.0 s in, beat 12 is 8.0 s in,
     * and the clip is 6.0 s old. Dividing both endpoints by the 60 BPM in force
     * reads 8.0 s and stretches the clip's own history along with the beat.
     */
    it('anchors clip time on the integrated clip start rather than the clip start beat', async () => {
        const proc = await loadProcessor();
        const transportSAB = makePlayingTransport(12, 60, 8);
        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE, transportSAB });

        sendMessage(proc, {
            type: 'update-state',
            clips: { c1: { startBeat: 4, endBeat: 20, startSeconds: 2, blobs: TEMPO_CHANGE_BLOBS } },
        });

        renderQuantum(proc);

        expect(shiftCalls.at(-1)).toBe(4);
    });

    it('applies the clip state from the offline clock with no transport SAB', async () => {
        const proc = await loadProcessor();
        vi.stubGlobal('currentFrame', 60_000);
        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });

        sendMessage(proc, {
            type: 'update-state',
            clips: {
                c1: {
                    startBeat: 0,
                    endBeat: 4,
                    startSeconds: 0,
                    startSongSeconds: 0,
                    endSongSeconds: 3,
                    blobs: [{ startTime: 1, endTime: 1.5, pitchCenterCents: 6200, originalPitchCenterCents: 6000 }],
                },
            },
        });
        sendMessage(proc, { type: 'offline-clock', offsetSeconds: 0 });

        renderQuantum(proc);

        // Frame 60,000 at 48 kHz is 1.25 s of song time, inside the blob.
        expect(shiftCalls.at(-1)).toBe(2);
    });

    it('shifts the offline clock by the same anchor the clip scheduler uses', async () => {
        const proc = await loadProcessor();
        vi.stubGlobal('currentFrame', 48_000);
        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        sendMessage(proc, {
            type: 'update-state',
            clips: {
                c1: {
                    startBeat: 0,
                    endBeat: 4,
                    startSeconds: 0,
                    startSongSeconds: 0,
                    endSongSeconds: 0.5,
                    blobs: [{ startTime: 0, endTime: 0.5, pitchCenterCents: 6400, originalPitchCenterCents: 6000 }],
                },
            },
        });
        sendMessage(proc, { type: 'offline-clock', offsetSeconds: -0.75 });

        renderQuantum(proc);

        // 1 s of frame time with a -0.75 s offset is 0.25 s of song time. Without
        // the offset the clip has already ended and the shift would be zero.
        expect(shiftCalls.at(-1)).toBe(4);
    });

    it('scopes offline clips by song seconds and clears the shift after the last one', async () => {
        const proc = await loadProcessor();
        vi.stubGlobal('currentFrame', 72_000);
        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        sendMessage(proc, {
            type: 'update-state',
            clips: {
                first: {
                    startBeat: 0,
                    endBeat: 2,
                    startSeconds: 0,
                    startSongSeconds: 0,
                    endSongSeconds: 1,
                    blobs: [{ startTime: 0, endTime: 10, pitchCenterCents: 6100, originalPitchCenterCents: 6000 }],
                },
                second: {
                    startBeat: 2,
                    endBeat: 4,
                    startSeconds: 1,
                    startSongSeconds: 1.25,
                    endSongSeconds: 2,
                    blobs: [{ startTime: 0, endTime: 10, pitchCenterCents: 6500, originalPitchCenterCents: 6000 }],
                },
            },
        });
        sendMessage(proc, { type: 'offline-clock', offsetSeconds: 0 });

        renderQuantum(proc);
        expect(shiftCalls.at(-1)).toBe(5);

        vi.stubGlobal('currentFrame', 144_000);
        renderQuantum(proc);
        expect(shiftCalls.at(-1)).toBe(0);
    });

    it('does not select an offline clip that has no song-time bounds', async () => {
        const proc = await loadProcessor();
        vi.stubGlobal('currentFrame', 48_000);
        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        sendMessage(proc, {
            type: 'update-state',
            clips: {
                c1: {
                    startBeat: 0,
                    endBeat: 4,
                    startSeconds: 0,
                    blobs: [{ startTime: 0, endTime: 10, pitchCenterCents: 6200, originalPitchCenterCents: 6000 }],
                },
            },
        });
        sendMessage(proc, { type: 'offline-clock', offsetSeconds: 0 });

        renderQuantum(proc);

        expect(shiftCalls.at(-1)).toBe(0);
    });

    it('faults and passthrough-copies when the WASM instance throws mid-process', async () => {
        const proc = await loadProcessor();
        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        // Sabotage the instance by replacing process() to throw.
        const inst = (proc as unknown as { _instance: { process(): number } })._instance;
        inst.process = () => {
            throw new Error('wasm trap');
        };
        const output = [new Float32Array([0, 0, 0, 0]), new Float32Array([0, 0, 0, 0])];
        proc.process([[new Float32Array([0.5, 0.6, 0.7, 0.8])], [new Float32Array([0.5, 0.6, 0.7, 0.8])]], [output]);
        const errors = postedMessages.filter(
            (m) => typeof m === 'object' && m !== null && 'type' in m && (m as { type: string }).type === 'error'
        );
        expect(errors).toHaveLength(1);
        expect(errors[0]).toEqual({
            type: 'error',
            message: 'Audio processor failed',
            code: 'process-failed',
            frame: 0,
        });
        // Passthrough copied the input into the (4-frame) output (Float32).
        expect(Array.from(output[0]!)).toEqual([0.5, 0.6, 0.7, 0.8].map((v) => new Float32Array([v])[0]));
        expect(proc._faulted).toBe(true);
    });
});

/**
 * Two distinct channels of band-limited-looking content, well away from the
 * mock heap ramp (which starts at 1 and climbs), so "the output is the input"
 * cannot be satisfied by whatever happens to sit in WASM memory.
 */
function distinctStereoInput(): { leftIn: Float32Array; rightIn: Float32Array } {
    const leftIn = new Float32Array(FRAMES);
    const rightIn = new Float32Array(FRAMES);
    for (let index = 0; index < FRAMES; index++) {
        leftIn[index] = Math.sin(index * 0.11) * 0.5;
        rightIn[index] = Math.cos(index * 0.07) * 0.25;
    }
    return { leftIn, rightIn };
}

describe('KneadProcessor bypass', () => {
    beforeEach(() => {
        shiftCalls.length = 0;
        retuneSpeedCalls.length = 0;
        formantPreserveCalls.length = 0;
        processCalls.length = 0;
        postedMessages.length = 0;
        legacyBinary = false;
    });

    it('copies the input to the output sample for sample while bypassed', async () => {
        const proc = await loadProcessor();
        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        seedHeapRamp();
        sendMessage(proc, { type: 'bypass', bypassed: true });

        const { leftIn, rightIn } = distinctStereoInput();
        const leftOut = new Float32Array(FRAMES);
        const rightOut = new Float32Array(FRAMES);
        // The first block after the toggle carries the crossfade; the dry path
        // is bit-exact only once the ramp has arrived. Render twice so this
        // asserts the settled state; the ramp itself is not checked here.
        proc.process([[leftIn, rightIn]], [[leftOut, rightOut]]);
        proc.process([[leftIn, rightIn]], [[leftOut, rightOut]]);

        expect(Array.from(leftOut)).toEqual(Array.from(leftIn));
        expect(Array.from(rightOut)).toEqual(Array.from(rightIn));
        // Guard the guard: the wasm result window that the un-bypassed path
        // copies is not the dry signal, so passing here is not a coincidence.
        expect(heapWindow(OUT_LEFT_PTR)).not.toEqual(Array.from(leftIn));
        expect(heapWindow(OUT_RIGHT_PTR)).not.toEqual(Array.from(rightIn));
    });

    it('routes the wasm result again once bypass is turned off', async () => {
        const proc = await loadProcessor();
        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        const { leftIn, rightIn } = distinctStereoInput();
        const leftOut = new Float32Array(FRAMES);
        const rightOut = new Float32Array(FRAMES);

        sendMessage(proc, { type: 'bypass', bypassed: true });
        proc.process([[leftIn, rightIn]], [[leftOut, rightOut]]);

        seedHeapRamp();
        sendMessage(proc, { type: 'bypass', bypassed: false });
        // Twice, for the same reason as above: the first block back carries the
        // crossfade, and the wet path is exact only once the ramp has arrived.
        proc.process([[leftIn, rightIn]], [[leftOut, rightOut]]);
        proc.process([[leftIn, rightIn]], [[leftOut, rightOut]]);

        // Read the output windows from the mock heap after the call.
        expect(Array.from(leftOut)).toEqual(heapWindow(OUT_LEFT_PTR));
        expect(Array.from(rightOut)).toEqual(heapWindow(OUT_RIGHT_PTR));
        expect(Array.from(leftOut)).not.toEqual(Array.from(leftIn));
    });

    /**
     * The swap itself must be a crossfade, not a splice.
     *
     * The wet path lags the dry by 2047 samples, so the two are ~43 ms apart in
     * the source and decorrelated. Switching between them in one sample is a
     * discontinuity on both edges — engaging bypass and leaving it — and reads
     * as a click on any non-silent programme.
     *
     * Asserted as a bound on the sample-to-sample step rather than on the
     * values, because the claim is about continuity, not about which path is
     * showing.
     */
    it('crossfades into bypass rather than splicing the dry signal in', async () => {
        const proc = await loadProcessor();
        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        seedHeapRamp();

        // A steady level on both paths, differing between them: any splice
        // shows up as a single step of the full difference, while a crossfade
        // spreads it over BYPASS_FADE_SAMPLES.
        const leftIn = new Float32Array(FRAMES).fill(0.8);
        const rightIn = new Float32Array(FRAMES).fill(0.8);
        const leftOut = new Float32Array(FRAMES);
        const rightOut = new Float32Array(FRAMES);

        proc.process([[leftIn, rightIn]], [[leftOut, rightOut]]);
        const wetLevel = leftOut[FRAMES - 1] ?? 0;

        sendMessage(proc, { type: 'bypass', bypassed: true });
        proc.process([[leftIn, rightIn]], [[leftOut, rightOut]]);

        const biggestStep = Array.from(leftOut)
            .slice(1)
            .reduce((worst, sample, index) => Math.max(worst, Math.abs(sample - (leftOut[index] ?? 0))), 0);
        const spliceSize = Math.abs(0.8 - wetLevel);

        expect(spliceSize).toBeGreaterThan(0.1);
        expect(biggestStep).toBeLessThan(spliceSize / 4);
    });

    it('keeps feeding the engine while bypassed so resuming has no stale analysis frame', async () => {
        const proc = await loadProcessor();
        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        sendMessage(proc, { type: 'bypass', bypassed: true });

        const { leftIn, rightIn } = distinctStereoInput();
        proc.process([[leftIn, rightIn]], [[new Float32Array(FRAMES), new Float32Array(FRAMES)]]);

        // Bypass swaps the OUTPUT only. Knead buffers a 2048-sample analysis
        // frame, so an engine starved for the duration of a bypass would emit
        // pre-bypass audio for ~43 ms after resuming. The live block must still
        // reach the engine's input window, and the shift tracking must stay live.
        expect(processCalls).toEqual([FRAMES]);
        expect(heapWindow(IN_RIGHT_PTR)).toEqual(Array.from(rightIn));
        expect(shiftCalls).toEqual([0]);
    });

    it('drains the engine while bypassed and leaves disconnected dry output silent', async () => {
        const proc = await loadProcessor();
        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        sendMessage(proc, { type: 'bypass', bypassed: true });
        const silence = new Float32Array(FRAMES);
        proc.process([[silence]], [[new Float32Array(FRAMES), new Float32Array(FRAMES)]]);
        processCalls.length = 0;
        seedHeapRamp();
        const output = [new Float32Array(FRAMES).fill(9), new Float32Array(FRAMES).fill(9)];

        proc.process([[]], [output]);

        expect(processCalls).toEqual([FRAMES]);
        expect(heapWindow(IN_RIGHT_PTR)).toEqual(Array(FRAMES).fill(0));
        expect(Array.from(output[0]!)).toEqual(Array(FRAMES).fill(0));
        expect(Array.from(output[1]!)).toEqual(Array(FRAMES).fill(0));
    });

    it('keeps reporting its group delay across a bypass toggle so the track stays time-aligned', async () => {
        const proc = await loadProcessor();
        sendMessage(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        expect(postedMessages).toEqual([{ type: 'ready', latency: KNEAD_LATENCY_SAMPLES }]);

        sendMessage(proc, { type: 'bypass', bypassed: true });
        sendMessage(proc, { type: 'bypass', bypassed: false });

        // PDC is told Knead's delay exactly once, on the ready handshake. A
        // bypass that retracted or re-posted it would slide the track by 2047
        // samples on every toggle, which is an A/B that also moves the timing.
        expect(postedMessages).toEqual([{ type: 'ready', latency: KNEAD_LATENCY_SAMPLES }]);
    });
});
