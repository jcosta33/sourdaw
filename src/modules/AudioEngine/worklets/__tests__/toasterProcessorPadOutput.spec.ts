import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    loadProcessor,
    MINIMAL_WASM_MODULE,
    padDryRoutedCalls,
    resetToasterProcessorHarness,
    send,
    toasterMockState,
} from '../../__tests__/toasterProcessorHarness';

beforeEach(() => {
    resetToasterProcessorHarness();
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.stubGlobal('currentFrame', 0);
});

describe('ToasterProcessor allNotesOff', () => {
    it('copies pad-pure stereo taps to outputs after the unchanged parent mix', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        const outputs = Array.from({ length: 17 }, () => [new Float32Array(8), new Float32Array(8)]);

        proc.process([[]], outputs);

        expect(outputs[0]?.[0]).toEqual(new Float32Array(8).fill(0.25));
        expect(outputs[0]?.[1]).toEqual(new Float32Array(8).fill(0.5));
        expect(outputs[1]?.[0]).toEqual(new Float32Array(8).fill(0.75));
        expect(outputs[1]?.[1]).toEqual(new Float32Array(8).fill(1));
        expect(outputs[2]?.[0]).toEqual(new Float32Array(8).fill(-0.25));
        expect(outputs[2]?.[1]).toEqual(new Float32Array(8).fill(-0.5));
        expect(outputs[3]?.[0]).toEqual(new Float32Array(8));
        expect(outputs[3]?.[1]).toEqual(new Float32Array(8));
    });

    it('excludes routed pad dry signal while preserving its tap and restores it on reset', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        const outputs = Array.from({ length: 17 }, () => [new Float32Array(8), new Float32Array(8)]);

        send(proc, { type: 'padDryRouted', pad: 0, routed: true });
        proc.process([[]], outputs);

        expect(padDryRoutedCalls).toEqual([[0, true]]);
        expect(outputs[0]?.[0]).toEqual(new Float32Array(8));
        expect(outputs[0]?.[1]).toEqual(new Float32Array(8));
        expect(outputs[1]?.[0]).toEqual(new Float32Array(8).fill(0.75));
        expect(outputs[1]?.[1]).toEqual(new Float32Array(8).fill(1));

        send(proc, { type: 'padDryRouted', pad: 0, routed: false });
        proc.process([[]], outputs);
        expect(padDryRoutedCalls).toEqual([
            [0, true],
            [0, false],
        ]);
        expect(outputs[0]?.[0]).toEqual(new Float32Array(8).fill(0.25));
        expect(outputs[0]?.[1]).toEqual(new Float32Array(8).fill(0.5));

        send(proc, { type: 'padDryRouted', pad: 0, routed: true });
        send(proc, { type: 'resetPadDryRouting' });
        proc.process([[]], outputs);
        expect(outputs[0]?.[0]).toEqual(new Float32Array(8).fill(0.25));
    });
});

describe('ToasterProcessor dispatch paths & process guards', () => {
    it('resetPadDryRouting clears all per-pad dry routing', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(proc, { type: 'padDryRouted', pad: 0, routed: true });
        expect(toasterMockState.padZeroDryRouted).toBe(true);
        send(proc, { type: 'resetPadDryRouting' });
        expect(toasterMockState.padZeroDryRouted).toBe(false);
    });
});
