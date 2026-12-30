import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    loadProcessor,
    MINIMAL_WASM_MODULE,
    noteOffCalls,
    noteOffVoiceCalls,
    noteOnCalls,
    noteOnVoiceCalls,
    padParamByIdCalls,
    padParamCalls,
    padParamId,
    padParamLockByIdCalls,
    resetToasterProcessorHarness,
    send,
} from '../../__tests__/toasterProcessorHarness';

beforeEach(() => {
    resetToasterProcessorHarness();
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.stubGlobal('currentFrame', 0);
});

describe('ToasterProcessor allNotesOff', () => {
    // ── Fix 4: a single allNotesOff message releases every pad ──
    //
    // The transport's stop path used to fan out 16 note-off postMessages per
    // Toaster device. The processor now releases all 16 pads on one message.
    it('releases all 16 pads on a single allNotesOff message', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });

        send(proc, { type: 'allNotesOff' });

        expect(noteOffCalls.length).toBe(16);
        expect(noteOffCalls[0]).toBe(0);
        expect(noteOffCalls[15]).toBe(15);
        expect(new Set(noteOffCalls).size).toBe(16);
    });

    it('drops not-yet-dispatched scheduled hits so a queued noteOn cannot retrigger', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });

        send(proc, { type: 'noteOn', pad: 3, velocity: 100, sampleFrame: 10_000 });
        expect(proc._queue.length).toBe(1);

        send(proc, { type: 'allNotesOff' });

        expect(proc._queue.length).toBe(0);
        expect(proc._queueHead).toBe(0);

        const output = [new Float32Array(128), new Float32Array(128)];
        vi.stubGlobal('currentFrame', 20_000);
        proc.process([[]], [output]);
        expect(noteOnCalls).not.toContain(3);
        vi.stubGlobal('currentFrame', 0);
    });

    it('dispatches a scheduled hit and its locks only when the audio frame arrives', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        // Locks arrive as numeric TOASTER_PAD_PARAM_IDS entries — the producer
        // translated the names on the main thread (#4633) — and stage into the
        // engine's per-hit overlay rather than persistent pad state (#4636).
        send(proc, {
            type: 'scheduledHit',
            pad: 3,
            velocity: 100,
            sampleFrame: 10_000,
            padParams: [
                { id: padParamId('tone'), value: 0.7 },
                { id: padParamId('engineType'), value: 2 },
            ],
        });

        expect(noteOnCalls).toEqual([]);
        expect(padParamLockByIdCalls).toEqual([]);

        vi.stubGlobal('currentFrame', 9_900);
        const output = [new Float32Array(128), new Float32Array(128)];
        proc.process([[]], [output]);

        expect(noteOnCalls).toEqual([3]);
        expect(padParamLockByIdCalls).toEqual([
            [3, padParamId('tone'), 0.7],
            [3, padParamId('engineType'), 2],
        ]);
        // No persistent write, and no restore: the overlay cleared at note_on.
        expect(padParamCalls).toEqual([]);
        expect(padParamByIdCalls).toEqual([]);
        vi.stubGlobal('currentFrame', 0);
    });

    it('cancels future sequencer hits without releasing voices or deleting queued MIDI', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(proc, {
            type: 'scheduledHit',
            pad: 5,
            velocity: 100,
            sampleFrame: 10_000,
            padParams: [],
        });
        send(proc, { type: 'noteOn', pad: 7, velocity: 90, sampleFrame: 11_000 });

        send(proc, { type: 'cancelScheduled' });

        expect(proc._queue).toEqual([{ type: 'noteOn', pad: 7, velocity: 90, sampleFrame: 11_000 }]);
        expect(noteOffCalls).toEqual([]);
    });

    it('evaluates fill conditions at the queued sample frame using the latest state', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(proc, {
            type: 'scheduledHit',
            pad: 1,
            velocity: 100,
            sampleFrame: 1_000,
            padParams: [],
            fillCondition: 'fill',
        });
        send(proc, {
            type: 'scheduledHit',
            pad: 2,
            velocity: 100,
            sampleFrame: 1_000,
            padParams: [],
            fillCondition: 'not-fill',
        });
        send(proc, { type: 'fillState', active: true });

        vi.stubGlobal('currentFrame', 900);
        const output = [new Float32Array(128), new Float32Array(128)];
        proc.process([[]], [output]);

        expect(noteOnCalls).toEqual([1]);
        vi.stubGlobal('currentFrame', 0);
    });
});

describe('ToasterProcessor dispatch paths & process guards', () => {
    it('dispatches immediate noteOn/noteOff (sampleFrame <= currentFrame) without queueing', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        vi.stubGlobal('currentFrame', 1000);
        // sampleFrame absent → dispatched immediately (not enqueued).
        send(proc, { type: 'noteOn', pad: 4, velocity: 0.8, note: 64 });
        // sampleFrame == currentFrame → dispatched immediately (<= guard).
        send(proc, { type: 'noteOff', pad: 4, sampleFrame: 1000 });
        expect(noteOnCalls).toContain(4);
        expect(noteOffCalls).toContain(4);
    });

    it('scheduledHit applies its locks through the per-hit overlay and never writes the pad persistently', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        vi.stubGlobal('currentFrame', 1000);
        send(proc, {
            type: 'scheduledHit',
            pad: 1,
            velocity: 0.9,
            sampleFrame: 1000,
            padParams: [{ id: padParamId('volume'), value: 0.5 }],
        });
        expect(noteOnCalls).toContain(1);
        expect(padParamLockByIdCalls).toEqual([[1, padParamId('volume'), 0.5]]);
        expect(padParamByIdCalls).toEqual([]);
    });

    it('drainQueue stops at a future sampleFrame and resets the head when drained', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        // Queue a hit far in the future.
        send(proc, { type: 'noteOn', pad: 6, velocity: 1, sampleFrame: 50_000 });
        expect(proc._queue.length).toBe(1);
        // Render a block well before the queue head → drains nothing (break).
        vi.stubGlobal('currentFrame', 0);
        proc.process([[]], [[new Float32Array(128), new Float32Array(128)]]);
        expect(noteOnCalls).not.toContain(6);
        // Now advance to drain it → head resets to 0 (empty queue path).
        vi.stubGlobal('currentFrame', 50_000);
        proc.process([[]], [[new Float32Array(128), new Float32Array(128)]]);
        expect(noteOnCalls).toContain(6);
        expect(proc._queue.length).toBe(0);
        expect(proc._queueHead).toBe(0);
        vi.stubGlobal('currentFrame', 0);
    });

    it('voices a hit landing on a block boundary in that block, not the one before it', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init' });
        noteOnCalls.length = 0;

        // Block 1 renders frames [0, 127]; block 2 renders [128, 255].
        // Pad 2 @127 is the last frame of block 1; pad 5 @128 is the FIRST
        // frame of block 2 and must not be struck until block 2.
        send(proc, { type: 'noteOn', pad: 2, velocity: 100, sampleFrame: 127 });
        send(proc, { type: 'noteOn', pad: 5, velocity: 100, sampleFrame: 128 });

        vi.stubGlobal('currentFrame', 0);
        proc.process([[]], [[new Float32Array(128), new Float32Array(128)]]);
        expect(noteOnCalls).toEqual([2]);

        vi.stubGlobal('currentFrame', 128);
        proc.process([[]], [[new Float32Array(128), new Float32Array(128)]]);
        expect(noteOnCalls).toEqual([2, 5]);

        vi.stubGlobal('currentFrame', 0);
    });

    // ── scheduledHit fill-condition suppression (line 266) ───────────────────

    it('suppresses a fill-conditioned scheduledHit when the fill is not active', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        vi.stubGlobal('currentFrame', 1000);
        // fillCondition 'fill' but _fillActive is false ⇒ break, no note_on.
        send(proc, {
            type: 'scheduledHit',
            pad: 2,
            velocity: 0.9,
            sampleFrame: 1000,
            padParams: [],
            fillCondition: 'fill',
        });
        expect(noteOnCalls).not.toContain(2);
        vi.stubGlobal('currentFrame', 0);
    });

    // ── scheduledHit padParam id passthrough (line 273) ─────────────────────

    it('forwards a scheduled hit’s pad param ids verbatim, including undeclared ones', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        vi.stubGlobal('currentFrame', 1000);
        // Name-to-id translation — including dropping unknown names — is the
        // main thread's job (#4633); the worklet passes ids through untouched
        // and Rust's `set_pad_param_lock_by_id` fall-through ignores undeclared
        // ones.
        send(proc, {
            type: 'scheduledHit',
            pad: 3,
            velocity: 0.8,
            sampleFrame: 1000,
            padParams: [{ id: 999, value: 0.42 }],
        });
        expect(padParamLockByIdCalls).toContainEqual([3, 999, 0.42]);
        vi.stubGlobal('currentFrame', 0);
    });

    it('forwards the MIDI channel and source voice identity to the drum engine', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });

        send(proc, { type: 'noteOn', pad: 2, velocity: 100, note: 64, channel: 4, voiceId: 77 });
        send(proc, { type: 'noteOff', pad: 2, channel: 4, voiceId: 77 });

        expect(noteOnVoiceCalls).toEqual([[2, 100, 64, 4, 77]]);
        expect(noteOffVoiceCalls).toEqual([[2, 77]]);
    });
});
