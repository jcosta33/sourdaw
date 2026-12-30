import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    kitParamCalls,
    loadProcessor,
    MINIMAL_WASM_MODULE,
    padParamCalls,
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

describe('ToasterProcessor dispatch paths & process guards', () => {
    it('dispatches kit param (KIT_PARAM_MAP), pad param (PAD_PARAM_MAP), and unmapped fallbacks', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(proc, { type: 'param', name: 'swing', value: 0.6 }); // → swing
        send(proc, { type: 'param', name: 'unknownKit', value: 0.1 }); // fallback as-is
        send(proc, { type: 'padParam', pad: 2, name: 'engineType', value: 3 }); // → engine_type
        send(proc, { type: 'padParam', pad: 2, name: 'unknownPad', value: 0.4 }); // fallback as-is
        expect(kitParamCalls).toContainEqual(['swing', 0.6]);
        expect(kitParamCalls).toContainEqual(['unknownKit', 0.1]);
        expect(padParamCalls).toContainEqual([2, 'engine_type', 3]);
        expect(padParamCalls).toContainEqual([2, 'unknownPad', 0.4]);
    });

    it('converts persisted Toaster delay milliseconds to the Rust engine seconds contract', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });

        // Live edits arrive camelCase while kit hydration/offline projection
        // already uses snake_case. Both carry ToasterKit.delayTime in ms; Rust's
        // StereoDelay::set_param multiplies delay_time by sample rate as seconds.
        send(proc, { type: 'param', name: 'delayTime', value: 375 });
        send(proc, { type: 'param', name: 'delay_time', value: 500 });

        expect(kitParamCalls).toContainEqual(['delay_time', 0.375]);
        expect(kitParamCalls).toContainEqual(['delay_time', 0.5]);
    });

    /**
     * This processor is the camelCase/snake_case boundary, and both runtimes cross
     * it. A panel edit reaches `ToasterNode.setPadParam` with the `PadState` key —
     * `filterCutoff` — because that key also addresses the store; the offline
     * projection (`projectToasterKitToEngineMessages`) posts the engine spelling
     * `filter_cutoff` directly. `PAD_PARAM_MAP` is what makes those the same write,
     * so the two runtimes converge here rather than in either caller.
     *
     * Worth pinning explicitly: `filterCutoff` is the only mapped name the live
     * pad-param use case emits for the `ToasterPanel` cutoff knob, so it —
     * not `engineType` — is the entry whose removal
     * would silently drop a real user edit at `Pad::set_param`'s `_ => {}` arm.
     */
    it('resolves a live pad edit and the offline projection to the same engine param name', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init' });

        // What `setToasterPadParam` puts on the wire: the
        // `PadState` key, unchanged.
        send(proc, { type: 'padParam', pad: 3, name: 'filterCutoff', value: 8000 });
        // What `projectToasterKitToEngineMessages` posts for the same field.
        send(proc, { type: 'padParam', pad: 3, name: 'filter_cutoff', value: 8000 });

        const namesForPad3 = padParamCalls.filter(([pad]) => pad === 3).map(([, name]) => name);
        expect(namesForPad3).toEqual(['filter_cutoff', 'filter_cutoff']);
    });
});
