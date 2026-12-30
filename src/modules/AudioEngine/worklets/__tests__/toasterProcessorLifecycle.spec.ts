import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    advanceSilenceCalls,
    kitParamCalls,
    loadProcessor,
    MINIMAL_WASM_MODULE,
    noteOnCalls,
    processCalls,
    resetToasterProcessorHarness,
    send,
    toasterMockState,
    ToasterInstanceMock,
    WASM_BLOCK_SAMPLES,
    WASM_HEAP,
} from '../../__tests__/toasterProcessorHarness';

beforeEach(() => {
    resetToasterProcessorHarness();
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.stubGlobal('currentFrame', 0);
});

describe('ToasterProcessor allNotesOff', () => {
    it('advances control state and hard-zeros every output without calling WASM process while asleep', async () => {
        toasterMockState.lifecycleState = 3;
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        processCalls.length = 0;
        const outputs = Array.from({ length: 17 }, () => [new Float32Array(8).fill(1), new Float32Array(8).fill(-1)]);

        expect(proc.process([[]], outputs)).toBe(true);

        expect(processCalls).toEqual([]);
        expect(advanceSilenceCalls).toEqual([8]);
        expect(outputs.every((output) => output.every((channel) => channel.every((sample) => sample === 0)))).toBe(
            true
        );
    });

    it('dispatches a due note before the sleep check and renders the woken voice', async () => {
        toasterMockState.lifecycleState = 3;
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        processCalls.length = 0;
        send(proc, { type: 'noteOn', pad: 4, velocity: 100, sampleFrame: 64 });
        vi.stubGlobal('currentFrame', 0);
        const output = [new Float32Array(128), new Float32Array(128)];

        proc.process([[]], [output]);

        expect(noteOnCalls).toContain(4);
        expect(processCalls).toEqual([128]);
    });

    it('contains a queued WASM dispatch trap and faults the processor instead of escaping process()', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        processCalls.length = 0;
        send(proc, { type: 'noteOn', pad: 4, velocity: 100, sampleFrame: 64 });
        toasterMockState.noteOnShouldThrow = true;
        const postMessage = vi.mocked(proc.port.postMessage);

        expect(proc.process([[]], [[new Float32Array(128), new Float32Array(128)]])).toBe(false);
        expect(postMessage).toHaveBeenCalledWith({
            type: 'error',
            message: 'Audio processor failed',
            code: 'process-failed',
            frame: 0,
        });
        expect(processCalls).toEqual([]);
        expect(proc.process([[]], [[new Float32Array(128), new Float32Array(128)]])).toBe(false);
    });

    it('silences partial output and stops after a late render fault', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        const postMessage = vi.mocked(proc.port.postMessage);
        postMessage.mockClear();
        const lifecycle = vi
            .spyOn(ToasterInstanceMock.prototype, 'lifecycle_state')
            .mockReturnValueOnce(0)
            .mockImplementationOnce(() => {
                throw new Error('late trap');
            });
        const process = vi.spyOn(ToasterInstanceMock.prototype, 'process').mockImplementationOnce(() => {
            new Float32Array(WASM_HEAP).fill(0.5);
            return 0;
        });
        const outputs = Array.from({ length: 17 }, () => [
            new Float32Array(128).fill(9),
            new Float32Array(128).fill(9),
        ]);
        expect(proc.process([[]], outputs)).toBe(false);
        for (const output of outputs) {
            expect(output[0]).toEqual(new Float32Array(128));
            expect(output[1]).toEqual(new Float32Array(128));
        }
        expect(proc.process([[]], outputs)).toBe(false);
        expect(process).toHaveBeenCalledOnce();
        expect(postMessage).toHaveBeenCalledExactlyOnceWith({
            type: 'error',
            message: 'Audio processor failed',
            code: 'process-failed',
            frame: 0,
        });
        lifecycle.mockRestore();
    });

    it('publishes lifecycle transitions through the shared telemetry slot', async () => {
        toasterMockState.lifecycleState = 3;
        const proc = await loadProcessor();
        const sab = new SharedArrayBuffer(32 * Float32Array.BYTES_PER_ELEMENT);
        const view = new Float32Array(sab);
        const seqView = new Int32Array(sab);
        send(proc, { type: 'init-sab', sab, byteOffset: 0 });
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });

        expect(view[0]).toBe(3);
        expect(Atomics.load(seqView, 31)).toBeGreaterThan(0);

        send(proc, { type: 'noteOn', pad: 1, velocity: 100 });

        expect(view[0]).toBe(0);
        expect(Atomics.load(seqView, 31) & 1).toBe(0);
    });

    it('acknowledges disposal and terminates the processor', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        const postMessage = vi.mocked(proc.port.postMessage);

        send(proc, { type: 'dispose' });

        expect(postMessage).toHaveBeenCalledWith({ type: 'disposed' });
        expect(proc.process([[]], [[new Float32Array(8), new Float32Array(8)]])).toBe(false);
    });

    it('hard-zeros an oversized render quantum without reading beyond WASM output buffers', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        const outputs = Array.from({ length: 17 }, () => [
            new Float32Array(WASM_BLOCK_SAMPLES + 1).fill(Number.NaN),
            new Float32Array(WASM_BLOCK_SAMPLES + 1).fill(Number.NaN),
        ]);

        proc.process([[]], outputs);

        expect(processCalls).toEqual([0]);
        expect(outputs.every((output) => output.every((channel) => channel.every((sample) => sample === 0)))).toBe(
            true
        );
    });
});

describe('ToasterProcessor dispatch paths & process guards', () => {
    it('ignores messages before init and reports WASM instantiation errors', async () => {
        const proc = await loadProcessor();
        // Before init: every message is dropped (the ready guard).
        send(proc, { type: 'noteOn', pad: 0, velocity: 1 });
        send(proc, { type: 'param', name: 'swing', value: 0.5 });
        expect(noteOnCalls).toEqual([]);
        expect(kitParamCalls).toEqual([]);

        toasterMockState.toasterInitShouldThrow = new Error('WASM instantiation failed');
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        const postMessage = vi.mocked(proc.port.postMessage);
        const errors = postMessage.mock.calls.filter((c) => (c[0] as { type?: string }).type === 'error');
        expect(errors).toHaveLength(1);
    });

    it('process guards: returns early when not ready, when output < 2 channels, when out0 absent', async () => {
        const proc = await loadProcessor();
        // Not ready → returns true, no process call.
        expect(proc.process([[]], [[new Float32Array(8), new Float32Array(8)]])).toBe(true);
        expect(processCalls).toEqual([]);

        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        // Parent output < 2 channels → early return.
        proc.process([[]], [[new Float32Array(8)]]);
        // out0 absent → early return (output[0] is undefined).
        proc.process([[]], [[undefined, new Float32Array(8)] as unknown as Float32Array[]]);
        // init calls process(0) once; no render process added.
        expect(processCalls).toEqual([0]);
    });

    // ── onmessage guards (lines 165, 174, 177) ──────────────────────────────

    it('ignores a second init once already ready (posts ready exactly once)', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });

        const ready = vi
            .mocked(proc.port.postMessage)
            .mock.calls.filter((c) => (c[0] as { type?: string }).type === 'ready');
        expect(ready).toHaveLength(1);
    });

    it('reports String(error) when init throws a non-Error value', async () => {
        toasterMockState.toasterInitShouldThrow = 'wasm-boom';
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });

        const errorMsg = vi
            .mocked(proc.port.postMessage)
            .mock.calls.find((c) => (c[0] as { type?: string }).type === 'error');
        expect(errorMsg).toBeDefined();
        expect((errorMsg![0] as { message: string }).message).toBe('wasm-boom');
    });

    it('posts an error and stops taking work when a dispatched message throws while already ready', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        kitParamCalls.length = 0;
        vi.mocked(proc.port.postMessage).mockClear();

        const spy = vi.spyOn(ToasterInstanceMock.prototype, 'set_param').mockImplementation(() => {
            throw new Error('param trap while ready');
        });
        send(proc, { type: 'param', name: 'swing', value: 0.5 });
        spy.mockRestore();

        const errors = vi
            .mocked(proc.port.postMessage)
            .mock.calls.filter((c) => (c[0] as { type?: string }).type === 'error');
        expect(errors).toHaveLength(1);
        expect((errors[0]![0] as { message: string }).message).toBe('param trap while ready');

        // A throw here may mean the instance is trapped, so it stops being fed.
        send(proc, { type: 'param', name: 'swing', value: 0.25 });
        expect(kitParamCalls).toEqual([]);
        expect(proc.process([[]], [[new Float32Array(8), new Float32Array(8)]])).toBe(false);
    });
});
