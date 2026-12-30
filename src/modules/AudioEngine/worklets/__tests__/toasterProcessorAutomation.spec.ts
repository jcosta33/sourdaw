import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    loadProcessor,
    MINIMAL_WASM_MODULE,
    paramByIdCalls,
    resetToasterProcessorHarness,
    send,
} from '../../__tests__/toasterProcessorHarness';
import { TOASTER_AUTOMATION_PARAM_IDS } from '../../models/ToasterAutomationParams';

beforeEach(() => {
    resetToasterProcessorHarness();
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.stubGlobal('currentFrame', 0);
});

describe('ToasterProcessor allNotesOff', () => {
    it('evaluates numeric parameter schedules once per render quantum', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(proc, {
            type: 'paramAutomation',
            paramId: 1,
            segments: [{ startFrame: 0, endFrame: 256, startValue: 0.2, endValue: 0.8 }],
        });
        send(proc, {
            type: 'paramAutomation',
            paramId: 3,
            segments: [{ startFrame: 0, endFrame: 256, startValue: 0, endValue: 1 }],
        });
        for (const segments of [
            [{ startFrame: 64, endFrame: 256, startValue: 0, endValue: 1 }],
            [{ startFrame: 0, endFrame: 256, startValue: Number.NaN, endValue: 1 }],
            [
                { startFrame: 0, endFrame: 64, startValue: 0, endValue: 0.5 },
                { startFrame: 65, endFrame: 256, startValue: 0.5, endValue: 1 },
            ],
        ]) {
            send(proc, { type: 'paramAutomation', paramId: 2, segments });
        }
        send(proc, {
            type: 'paramAutomation',
            paramId: 2,
            segments: [{ startFrame: 0, endFrame: 256, startValue: 0.1, endValue: 0.9 }],
        });
        send(proc, {
            type: 'paramAutomation',
            paramId: 2,
            segments: [{ startFrame: 0, endFrame: 128, startValue: 0.3, endValue: 0.7 }],
        });
        const output = [new Float32Array(8), new Float32Array(8)];

        proc.process([[]], [output]);
        vi.stubGlobal('currentFrame', 128);
        proc.process([[]], [output]);

        expect(paramByIdCalls).toEqual([
            [1, 0.2],
            [2, 0.3],
            [1, 0.5],
            [2, 0.7],
        ]);
    });
});

describe('ToasterProcessor dispatch paths & process guards', () => {
    it('automation: interpolates mid-segment and snaps to endValue at/after endFrame', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        paramByIdCalls.length = 0;
        send(proc, {
            type: 'paramAutomation',
            paramId: 0,
            segments: [
                { startFrame: 0, endFrame: 128, startValue: 0, endValue: 1 },
                { startFrame: 128, endFrame: 384, startValue: 1, endValue: 0 },
            ],
        });
        // Frame 64 → mid-segment interpolation: 0 + (1-0)*(64/128) = 0.5.
        vi.stubGlobal('currentFrame', 64);
        proc.process([[]], [[new Float32Array(8), new Float32Array(8)]]);
        expect(paramByIdCalls).toContainEqual([0, 0.5]);

        // Frame 128 → at endFrame of segment 0 → endValue 1; segmentIndex advances.
        paramByIdCalls.length = 0;
        vi.stubGlobal('currentFrame', 128);
        proc.process([[]], [[new Float32Array(8), new Float32Array(8)]]);
        expect(paramByIdCalls).toContainEqual([0, 1]);

        // Frame 384 → past endFrame of segment 1 → endValue 0.
        paramByIdCalls.length = 0;
        vi.stubGlobal('currentFrame', 384);
        proc.process([[]], [[new Float32Array(8), new Float32Array(8)]]);
        expect(paramByIdCalls).toContainEqual([0, 0]);

        vi.stubGlobal('currentFrame', 0);
    });

    // Both ends of the ordinal guard, from a population the shared table
    // supplies rather than one written out here.
    //
    // The old coverage was two hardcoded literals — `paramId: 2` accepted,
    // `paramId: 3` and `5` rejected — which pins the bound only while the table
    // has exactly three entries. A fourth parameter would leave every one of
    // those assertions green while its automation was silently dropped, which is
    // precisely how Fermenter's `oscWaveform` shipped broken. Sending the
    // declared ordinals and one past the highest in a single batch, then
    // comparing the admitted set against the declared one, reds on a table that
    // grows without the guard following — and also on a guard that admits an
    // ordinal Rust cannot dispatch.
    it('admits exactly the ordinals the shared table declares, and nothing past them', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        paramByIdCalls.length = 0;

        const declaredOrdinals = Object.values(TOASTER_AUTOMATION_PARAM_IDS).sort((a, b) => a - b);
        const firstUnmappedOrdinal = Math.max(...declaredOrdinals) + 1;

        for (const ordinal of [...declaredOrdinals, firstUnmappedOrdinal]) {
            send(proc, {
                type: 'paramAutomation',
                paramId: ordinal,
                // Single flat segment: the value applied on the first block is
                // `startValue`, distinct per ordinal so a schedule landing on the
                // wrong slot is visible in the value as well as the id.
                segments: [{ startFrame: 0, endFrame: 128, startValue: ordinal + 1, endValue: ordinal + 1 }],
            });
        }

        proc.process([[]], [[new Float32Array(8), new Float32Array(8)]]);

        expect(paramByIdCalls.sort((a, b) => a[0] - b[0])).toEqual(
            declaredOrdinals.map((ordinal) => [ordinal, ordinal + 1])
        );
    });

    it('automation rejects malformed schedules (bad paramId, gaps, non-contiguous frames)', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        // An ordinal the shared table does not declare.
        send(proc, {
            type: 'paramAutomation',
            paramId: 5,
            segments: [{ startFrame: 0, endFrame: 128, startValue: 0, endValue: 1 }],
        });
        // Non-contiguous: segment 1 startFrame (130) != previousEnd (128).
        send(proc, {
            type: 'paramAutomation',
            paramId: 0,
            segments: [
                { startFrame: 0, endFrame: 128, startValue: 0, endValue: 1 },
                { startFrame: 130, endFrame: 256, startValue: 1, endValue: 0 },
            ],
        });
        // Empty segments.
        send(proc, { type: 'paramAutomation', paramId: 0, segments: [] });
        paramByIdCalls.length = 0;
        proc.process([[]], [[new Float32Array(8), new Float32Array(8)]]);
        expect(paramByIdCalls).toEqual([]);
    });

    // #4744: a clip-scoped lane on a clip that starts after the region start
    // compiles to a stream opening at the clip's first frame. The processor
    // used to refuse every such stream at its own copy of the contiguity
    // check, so relaxing only the node would not have fixed the bounce.
    it('applies a schedule that opens after frame 0, holding the pre-stream value until it does (#4744)', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        paramByIdCalls.length = 0;
        send(proc, {
            type: 'paramAutomation',
            paramId: 1,
            segments: [
                { startFrame: 480, endFrame: 608, startValue: 0.2, endValue: 0.8 },
                { startFrame: 608, endFrame: 608, startValue: 0.8, endValue: 0.8 },
            ],
        });

        // Before the stream opens the parameter keeps its pre-stream value:
        // the processor writes nothing.
        proc.process([[]], [[new Float32Array(8), new Float32Array(8)]]);
        expect(paramByIdCalls).toEqual([]);

        // The stream opens at frame 480 and follows the schedule from there.
        vi.stubGlobal('currentFrame', 480);
        proc.process([[]], [[new Float32Array(8), new Float32Array(8)]]);
        expect(paramByIdCalls).toEqual([[1, 0.2]]);

        vi.stubGlobal('currentFrame', 512);
        proc.process([[]], [[new Float32Array(8), new Float32Array(8)]]);
        expect(paramByIdCalls).toHaveLength(2);
        expect(paramByIdCalls[1]).toEqual([1, expect.closeTo(0.35, 12)]);
        vi.stubGlobal('currentFrame', 0);
    });

    it('still rejects a late-opening schedule whose segments do not chain (#4744)', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(proc, {
            type: 'paramAutomation',
            paramId: 1,
            segments: [
                { startFrame: 480, endFrame: 608, startValue: 0.2, endValue: 0.8 },
                { startFrame: 610, endFrame: 700, startValue: 0.8, endValue: 1 },
            ],
        });
        paramByIdCalls.length = 0;
        vi.stubGlobal('currentFrame', 480);
        proc.process([[]], [[new Float32Array(8), new Float32Array(8)]]);
        expect(paramByIdCalls).toEqual([]);
        vi.stubGlobal('currentFrame', 0);
    });

    // ── automation: value unchanged suppresses a redundant set_param_by_id ──

    it('does not re-apply an automation value that equals the last applied value', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        // A flat segment: startValue == endValue, so every frame computes the
        // same value. The first apply writes it; the second finds value ===
        // lastValue and skips the set_param_by_id call.
        send(proc, {
            type: 'paramAutomation',
            paramId: 1,
            segments: [{ startFrame: 0, endFrame: 1024, startValue: 0.5, endValue: 0.5 }],
        });
        paramByIdCalls.length = 0;
        // First render: value 0.5 != lastValue(undefined) ⇒ applied.
        vi.stubGlobal('currentFrame', 0);
        proc.process([[]], [[new Float32Array(8), new Float32Array(8)]]);
        expect(paramByIdCalls).toEqual([[1, 0.5]]);
        // Second render: value 0.5 === lastValue(0.5) ⇒ suppressed.
        paramByIdCalls.length = 0;
        vi.stubGlobal('currentFrame', 128);
        proc.process([[]], [[new Float32Array(8), new Float32Array(8)]]);
        expect(paramByIdCalls).toEqual([]);
        vi.stubGlobal('currentFrame', 0);
    });
});
