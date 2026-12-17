import { describe, it, expect, vi, beforeEach } from 'vitest';

import {
    clampDeviceParameterValue,
    isDeviceParameterAutomatable,
    quantiseDeviceParameterValue,
} from '#/modules/Arrangement/useCases';
import { automationSlewTickSecondsForGrain } from '#/utils/automationSlew';

import { createProofChamberNode } from '../../engine/ProofChamberNode';
import { LATENCY_REPORT_MESSAGE_TYPE, REPORT_LATENCY_MESSAGE_TYPE } from '../../models/OfflineLatencyReport';
import { PROOF_CHAMBER_AUTOMATION_PARAM_IDS } from '../../models/ProofChamberAutomationParams';
import { NativeDspDeviceStrategy } from '../../repositories/deviceStrategy/NativeDspDeviceStrategy';
import { constantTempoProjector } from '../../repositories/offlineScheduler/__tests__/constantTempoProjector';
import { scheduleTrackAutomation } from '../../repositories/offlineScheduler/automationScheduling';
import {
    RealFloat32Array,
    installWorkletGlobals,
    makeChannels,
    type GrowableMemory,
    createGrowableMemory,
    resetGrowableMemory,
} from '../../testing/wasmViewGrowthHarness';

vi.mock('#/infra/audioWorklet/workletInitShared', () => ({
    ensureWorkletRegistered: vi.fn().mockResolvedValue(undefined),
    fetchWasmModule: vi.fn(async () => ({ module: MINIMAL_WASM_MODULE, commit: vi.fn(), release: vi.fn() })),
    createReadyHandshake: vi.fn(() => ({
        promise: Promise.resolve({}),
        onMessage: () => 'other' as const,
        isSettled: () => true,
    })),
}));

vi.mock('../../worklets/proofChamberProcessor.ts?worker&url', () => ({ default: 'proof-chamber-processor-url' }));

/** Ordinals the shared table declares, ascending — never a list written here. */
const declaredProofChamberOrdinals = Object.values(PROOF_CHAMBER_AUTOMATION_PARAM_IDS).sort((a, b) => a - b);

// ProofChamberProcessor message handling, automation scheduling, and process
// passthrough/guard paths. The existing proofChamberProcessorWasmViews spec
// covers only the RT-1/RT-7 WASM-view growth; this drives the state machine.

type ProofChamberProcessorLike = {
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: ReturnType<typeof vi.fn> };
    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
};

const { registry } = installWorkletGlobals<ProofChamberProcessorLike>();

const HEAP_BYTES = 64 * 1024;
const OUT_LEFT_PTR = 0;
const OUT_RIGHT_PTR = 4096;
const FRAMES = 128;
const memory: GrowableMemory = createGrowableMemory(HEAP_BYTES);

const paramCalls: Array<{ name: string; value: number }> = [];
const paramByIdCalls: Array<{ id: number; value: number }> = [];
const processCalls: number[] = [];
const processInputs: Array<{ frames: number; leftFirst: number; rightFirst: number; rightLast: number }> = [];
let processShouldThrow = false;
let simulateWet = false;
const fullProcessInputs: Array<{ left: number[]; right: number[] }> = [];
// When true the engine's latency is derived from the parameters it has received.
let latencyFollowsParams = false;
// When non-null, initSync throws this value (covers String(error) + the
// error-after-ready arm of the onmessage catch).
let initShouldThrow: unknown = null;

class ProofChamberInstanceMock {
    set_param(name: string, value: number): void {
        paramCalls.push({ name, value });
    }
    set_param_by_id(id: number, value: number): void {
        paramByIdCalls.push({ id, value });
    }
    process(frames: number): number {
        processCalls.push(frames);
        if (processShouldThrow) {
            throw new Error('wasm trap');
        }
        const left = new RealFloat32Array(memory.buffer, OUT_LEFT_PTR, frames);
        const right = new RealFloat32Array(memory.buffer, OUT_RIGHT_PTR, frames);
        processInputs.push({
            frames,
            leftFirst: left[0] ?? 0,
            rightFirst: right[0] ?? 0,
            rightLast: right[frames - 1] ?? 0,
        });
        fullProcessInputs.push({ left: Array.from(left), right: Array.from(right) });
        if (simulateWet) {
            left.fill(0.125);
            right.fill(0.375);
        }
        return OUT_LEFT_PTR;
    }
    get_left_ptr(): number {
        return OUT_LEFT_PTR;
    }
    get_right_ptr(): number {
        return OUT_RIGHT_PTR;
    }
    get_latency(): number {
        return latencyFollowsParams ? 10 + paramCalls.length : 128;
    }
}

vi.mock('../../wasm/proof_chamber.js', () => ({
    initSync: vi.fn(() => {
        if (initShouldThrow !== null) {
            // eslint-disable-next-line @typescript-eslint/only-throw-error -- intentionally throws a non-Error value to exercise the String(error) catch arm
            throw initShouldThrow;
        }
        return { memory };
    }),
    ProofChamberInstance: ProofChamberInstanceMock,
}));

const MINIMAL_WASM_MODULE = new WebAssembly.Module(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));

async function loadProcessor(): Promise<ProofChamberProcessorLike> {
    await import('../proofChamberProcessor');
    const Ctor = registry.get('proof-chamber-processor');
    if (!Ctor) {
        throw new Error('proof-chamber-processor was not registered');
    }
    return new Ctor({ processorOptions: { wasmModule: MINIMAL_WASM_MODULE } });
}

function send(proc: ProofChamberProcessorLike, data: unknown): void {
    proc.port.onmessage?.({ data });
}

function stereo(frames: number, fill: number): Float32Array[] {
    return [new Float32Array(frames).fill(fill), new Float32Array(frames).fill(fill)];
}

function resetRecording(): void {
    paramCalls.length = 0;
    paramByIdCalls.length = 0;
    processCalls.length = 0;
    processInputs.length = 0;
    processShouldThrow = false;
    simulateWet = false;
    fullProcessInputs.length = 0;
    latencyFollowsParams = false;
    initShouldThrow = null;
}

describe('ProofChamberProcessor message handling', () => {
    beforeEach(() => {
        resetGrowableMemory(memory, HEAP_BYTES);
        resetRecording();
    });

    it('posts ready with the instance latency on init, and ignores a second init', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });

        const ready = proc.port.postMessage.mock.calls.filter((c) => (c[0] as { type: string }).type === 'ready');
        expect(ready).toHaveLength(1);
        expect((ready[0]![0] as { latency: number }).latency).toBe(128);
    });

    it('reports an init error when WASM instantiation throws', async () => {
        const proc = await loadProcessor();
        initShouldThrow = new Error('WASM instantiation failed');
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        const errors = proc.port.postMessage.mock.calls.filter((c) => (c[0] as { type?: string }).type === 'error');
        expect(errors).toHaveLength(1);
    });

    it('answers a report-latency request with null before an engine exists', async () => {
        const proc = await loadProcessor();

        send(proc, { type: REPORT_LATENCY_MESSAGE_TYPE });

        expect(proc.port.postMessage).toHaveBeenCalledExactlyOnceWith({
            type: LATENCY_REPORT_MESSAGE_TYPE,
            latency: null,
        });
    });

    it('answers a report-latency request with null once the processor has faulted', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        send(proc, {
            get type(): string {
                throw new Error('wasm trap');
            },
        });
        proc.port.postMessage.mockClear();

        send(proc, { type: REPORT_LATENCY_MESSAGE_TYPE });

        expect(proc.port.postMessage).toHaveBeenCalledExactlyOnceWith({
            type: LATENCY_REPORT_MESSAGE_TYPE,
            latency: null,
        });
    });

    it('answers a report-latency request with the latency the earlier parameters left behind', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        resetRecording();
        latencyFollowsParams = true;
        send(proc, { type: 'param', name: 'decay', value: 3.5 });
        send(proc, { type: 'param', name: 'mix', value: 0.5 });
        proc.port.postMessage.mockClear();

        send(proc, { type: REPORT_LATENCY_MESSAGE_TYPE });

        expect(paramCalls).toHaveLength(2);
        expect(proc.port.postMessage).toHaveBeenCalledExactlyOnceWith({
            type: LATENCY_REPORT_MESSAGE_TYPE,
            latency: 12,
        });
    });

    it('forwards param name/value to the instance', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        resetRecording();
        send(proc, { type: 'param', name: 'decay', value: 3.5 });
        expect(paramCalls).toContainEqual({ name: 'decay', value: 3.5 });
    });

    it('toggles bypass and passthrough-copies input while bypassed', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        resetRecording();
        send(proc, { type: 'bypass', bypassed: true });

        const output = makeChannels(2, FRAMES, (_ch, _frame) => 0); // zeroed
        proc.process([stereo(FRAMES, 0.4)], [output]);
        // bypassed ⇒ passthrough copies input
        for (const sample of output[0]!) {
            expect(sample).toBeCloseTo(0.4, 6);
        }
        expect(processCalls).toEqual([]); // instance.process not called
    });

    it('ignores param and paramAutomation messages before init (no instance)', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'param', name: 'decay', value: 1 });
        send(proc, {
            type: 'paramAutomation',
            paramId: 0,
            segments: [{ startFrame: 0, endFrame: 10, startValue: 0, endValue: 1 }],
        });
        expect(paramCalls).toEqual([]);
        expect(paramByIdCalls).toEqual([]);
    });

    // ── onmessage catch arms (proofChamberProcessor.ts:71, 74) ────────────────

    it('reports String(error) when init throws a non-Error value', async () => {
        initShouldThrow = 'chamber-boom';
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });

        const errorMsg = proc.port.postMessage.mock.calls.find((c) => (c[0] as { type?: string }).type === 'error');
        expect(errorMsg).toBeDefined();
        expect((errorMsg![0] as { message: string }).message).toBe('chamber-boom');
    });

    it('posts an error and stops taking work when set_param throws while already ready', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        resetRecording();
        proc.port.postMessage.mockClear();

        const spy = vi.spyOn(ProofChamberInstanceMock.prototype, 'set_param').mockImplementation(() => {
            throw new Error('param trap while ready');
        });
        send(proc, { type: 'param', name: 'decay', value: 2 });
        spy.mockRestore();

        const errors = proc.port.postMessage.mock.calls.filter((c) => (c[0] as { type?: string }).type === 'error');
        expect(errors).toHaveLength(1);
        expect((errors[0]![0] as { message: string }).message).toBe('param trap while ready');

        // A throw here may mean the instance is trapped, so it stops being fed.
        send(proc, { type: 'param', name: 'decay', value: 4 });
        expect(paramCalls).toEqual([]);
    });
});

describe('ProofChamberProcessor param automation', () => {
    beforeEach(() => {
        resetGrowableMemory(memory, HEAP_BYTES);
        resetRecording();
    });

    async function scheduleThroughNode(name: string, from: number, to: number) {
        const proc = await loadProcessor();
        const previousContext = globalThis.AudioContext;
        const previousWorklet = globalThis.AudioWorkletNode;
        class Context {
            state = 'running';
        }
        class Worklet {
            port = { postMessage: (data: unknown) => send(proc, data), onmessage: null };
        }
        vi.stubGlobal('AudioContext', Context);
        vi.stubGlobal('AudioWorkletNode', Worklet);
        try {
            const node = await createProofChamberNode(new Context() as unknown as BaseAudioContext);
            const strategy = new NativeDspDeviceStrategy(node);
            scheduleTrackAutomation({
                lanes: [
                    {
                        id: 'boolean-lane',
                        trackId: 'track-1',
                        parameterId: `oven:${name}`,
                        parameterName: name,
                        enabled: true,
                        minValue: 0,
                        maxValue: 1,
                        points: [
                            { beat: 0, value: from, curve: 'linear', tension: 0 },
                            { beat: 1.5, value: to, curve: 'linear', tension: 0 },
                        ],
                    },
                ],
                trackId: 'track-1',
                trackGainNode: { gain: {} } as GainNode,
                trackPanNode: { pan: {} } as StereoPannerNode,
                deviceEntries: [{ deviceId: 'oven', deviceType: 'dutch-oven', contributesAudio: true, strategy }],
                durationSeconds: 1,
                changes: [],
                sampleRate: 48_000,
                projectBeatToSeconds: constantTempoProjector(120),
                slewTickSeconds: automationSlewTickSecondsForGrain(10),
                compensationDelaySec: 0.008,
                deviceParameterLaw: {
                    acceptsAutomation: ({ deviceType, parameterId }) =>
                        isDeviceParameterAutomatable({ deviceType, paramId: parameterId }),
                    clampValue: clampDeviceParameterValue,
                    quantiseValue: quantiseDeviceParameterValue,
                },
                resolveLaneCeiling: (lane) => lane.maxValue,
            });
            resetRecording();
            const writes: Array<{ frame: number; value: number }> = [];
            const output = makeChannels(2, FRAMES, () => 0);
            const input = stereo(FRAMES, 0);
            for (let frame = 0; frame <= 48_000; frame += FRAMES) {
                vi.stubGlobal('currentFrame', frame);
                const before = paramByIdCalls.length;
                proc.process([input], [output]);
                for (const call of paramByIdCalls.slice(before)) {
                    expect(call.id).toBe(PROOF_CHAMBER_AUTOMATION_PARAM_IDS[name]);
                    writes.push({ frame, value: call.value });
                }
            }
            return writes;
        } finally {
            vi.stubGlobal('AudioContext', previousContext);
            vi.stubGlobal('AudioWorkletNode', previousWorklet);
            vi.stubGlobal('currentFrame', 0);
        }
    }

    it.each([
        ['freeze', 0, 1],
        ['freeze', 1, 0],
        ['shimmer', 0, 1],
        ['shimmer', 1, 0],
    ] as const)(
        'delivers scheduled %s %s-to-%s at the first applicable block without fractional writes',
        async (name, from, to) => {
            const writes = await scheduleThroughNode(name, from, to);

            expect(writes).toEqual([
                { frame: 0, value: from },
                { frame: 19_200, value: to },
            ]);
        }
    );

    it('retains continuous ramps through the same scheduler, node and processor path', async () => {
        const writes = await scheduleThroughNode('damping', 0, 1);

        expect(writes[0]).toEqual({ frame: 0, value: 0 });
        expect(writes.some(({ value }) => value > 0 && value < 1)).toBe(true);
        expect(writes.at(-1)?.value).toBeCloseTo(1);
    });

    it('preserves the stored value until the first segment starts', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(proc, { type: 'param', name: 'damping', value: 0.6 });
        resetRecording();
        send(proc, {
            type: 'paramAutomation',
            paramId: 2,
            segments: [{ startFrame: 256, endFrame: 512, startValue: 0.2, endValue: 0.8 }],
        });

        vi.stubGlobal('currentFrame', 0);
        proc.process([stereo(FRAMES, 0)], [makeChannels(2, FRAMES, () => 0)]);
        vi.stubGlobal('currentFrame', 128);
        proc.process([stereo(FRAMES, 0)], [makeChannels(2, FRAMES, () => 0)]);
        expect(paramByIdCalls).toEqual([]);

        vi.stubGlobal('currentFrame', 256);
        proc.process([stereo(FRAMES, 0)], [makeChannels(2, FRAMES, () => 0)]);
        vi.stubGlobal('currentFrame', 384);
        proc.process([stereo(FRAMES, 0)], [makeChannels(2, FRAMES, () => 0)]);
        vi.stubGlobal('currentFrame', 512);
        proc.process([stereo(FRAMES, 0)], [makeChannels(2, FRAMES, () => 0)]);
        vi.stubGlobal('currentFrame', 640);
        proc.process([stereo(FRAMES, 0)], [makeChannels(2, FRAMES, () => 0)]);
        expect(paramByIdCalls).toEqual([
            { id: 2, value: 0.2 },
            { id: 2, value: 0.5 },
            { id: 2, value: 0.8 },
        ]);
        vi.stubGlobal('currentFrame', 0);
    });

    it('rejects automation for an out-of-range, non-integer, or empty-segment paramId', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        resetRecording();

        // Ordinals the shared table does not declare, plus the two shapes no
        // table membership can express: a non-integer and a negative id.
        send(proc, {
            type: 'paramAutomation',
            paramId: 23,
            segments: [{ startFrame: 0, endFrame: 10, startValue: 0, endValue: 1 }],
        });
        send(proc, {
            type: 'paramAutomation',
            paramId: 1.5,
            segments: [{ startFrame: 0, endFrame: 10, startValue: 0, endValue: 1 }],
        });
        send(proc, {
            type: 'paramAutomation',
            paramId: -1,
            segments: [{ startFrame: 0, endFrame: 10, startValue: 0, endValue: 1 }],
        });
        send(proc, { type: 'paramAutomation', paramId: 0, segments: [] });
        // A schedule the guard *does* admit, sent in the same batch. Without it
        // this assertion was vacuous in a second way: the `outputs` argument was
        // passed unwrapped (`makeChannels(...)` rather than `[makeChannels(...)]`),
        // so `process` bailed before `_applyParamAutomation` ever ran and
        // `paramByIdCalls` stayed empty no matter what the guard admitted.
        send(proc, {
            type: 'paramAutomation',
            paramId: declaredProofChamberOrdinals[0],
            segments: [{ startFrame: 0, endFrame: 0, startValue: 0, endValue: 7 }],
        });

        proc.process([stereo(FRAMES, 0)], [makeChannels(2, FRAMES, () => 0)]);
        expect(paramByIdCalls).toEqual([{ id: declaredProofChamberOrdinals[0], value: 7 }]);
    });

    // The accept side, which rejection cases alone cannot supply: they separate
    // "too high" from "correct" but never "correct" from "too low". The guard
    // was a bare inline `paramId > 1` restating a two-key table it could not
    // see, so a third parameter would have been dropped with every existing
    // assertion still green. Population derived from the table, with one ordinal
    // past the highest sent in the same batch, so one set equality pins both
    // ends — and the value carried proves each schedule was evaluated rather
    // than merely admitted.
    it('admits exactly the ordinals the shared table declares, and nothing past them', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        resetRecording();

        const declaredOrdinals = declaredProofChamberOrdinals;
        const firstUnmappedOrdinal = Math.max(...declaredOrdinals) + 1;

        for (const ordinal of [...declaredOrdinals, firstUnmappedOrdinal]) {
            send(proc, {
                type: 'paramAutomation',
                paramId: ordinal,
                // Degenerate segment (endFrame <= startFrame) so the applied
                // value is endValue on the very first block, with no ramp.
                segments: [{ startFrame: 0, endFrame: 0, startValue: 0, endValue: ordinal + 1 }],
            });
        }

        proc.process([stereo(FRAMES, 0)], [makeChannels(2, FRAMES, () => 0)]);

        expect(paramByIdCalls.sort((a, b) => a.id - b.id)).toEqual(
            declaredOrdinals.map((ordinal) => ({ id: ordinal, value: ordinal + 1 }))
        );
    });

    it('writes the interpolated value once per change and dedupes unchanged values', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        resetRecording();

        // Segment 0..256, 0→10. currentFrame is stubbed at 0.
        send(proc, {
            type: 'paramAutomation',
            paramId: 1,
            segments: [{ startFrame: 0, endFrame: 256, startValue: 0, endValue: 10 }],
        });

        // First process at frame 0: value = startValue (0), lastValue undefined ⇒ writes.
        proc.process([stereo(FRAMES, 0)], [makeChannels(2, FRAMES, () => 0)]);
        expect(paramByIdCalls).toEqual([{ id: 1, value: 0 }]);

        // The stub repeats frame 0; the frame clock dates the next blocks 128 and 256.
        paramByIdCalls.length = 0;
        proc.process([stereo(FRAMES, 0)], [makeChannels(2, FRAMES, () => 0)]);
        proc.process([stereo(FRAMES, 0)], [makeChannels(2, FRAMES, () => 0)]);
        expect(paramByIdCalls).toEqual([
            { id: 1, value: 5 },
            { id: 1, value: 10 },
        ]);

        // Block 384 holds the segment's end value ⇒ deduped.
        paramByIdCalls.length = 0;
        proc.process([stereo(FRAMES, 0)], [makeChannels(2, FRAMES, () => 0)]);
        expect(paramByIdCalls).toEqual([]);
    });

    it('replaces an existing schedule for the same paramId', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        resetRecording();

        send(proc, {
            type: 'paramAutomation',
            paramId: 0,
            segments: [{ startFrame: 0, endFrame: 64, startValue: 0, endValue: 5 }],
        });
        send(proc, {
            type: 'paramAutomation',
            paramId: 0,
            segments: [{ startFrame: 0, endFrame: 64, startValue: 2, endValue: 9 }],
        });

        proc.process([stereo(FRAMES, 0)], [makeChannels(2, FRAMES, () => 0)]);
        // Second schedule's startValue wins.
        expect(paramByIdCalls).toEqual([{ id: 0, value: 2 }]);
    });

    // ── automation value math (lines 113, 120, 122) ──────────────────────────

    it('interpolates mid-segment, snaps to endValue at/after endFrame, and advances segments', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        resetRecording();

        // Two contiguous segments: 0..128 (0→10), 128..256 (10→0).
        send(proc, {
            type: 'paramAutomation',
            paramId: 0,
            segments: [
                { startFrame: 0, endFrame: 128, startValue: 0, endValue: 10 },
                { startFrame: 128, endFrame: 256, startValue: 10, endValue: 0 },
            ],
        });

        // Frame 64 ⇒ mid-segment interpolation: 0 + (10-0)*(64/128) = 5.
        paramByIdCalls.length = 0;
        vi.stubGlobal('currentFrame', 64);
        proc.process([stereo(FRAMES, 0)], [makeChannels(2, FRAMES, () => 0)]);
        expect(paramByIdCalls).toContainEqual({ id: 0, value: 5 });
        vi.stubGlobal('currentFrame', 0);

        // Frame 300 ⇒ past endFrame of the last segment ⇒ endValue 0. The
        // segment-advance while-loop (line 113) runs because frame >= endFrame(128).
        paramByIdCalls.length = 0;
        vi.stubGlobal('currentFrame', 300);
        proc.process([stereo(FRAMES, 0)], [makeChannels(2, FRAMES, () => 0)]);
        expect(paramByIdCalls).toContainEqual({ id: 0, value: 0 });
        vi.stubGlobal('currentFrame', 0);
    });
});

describe('ProofChamberProcessor process paths', () => {
    beforeEach(() => {
        resetGrowableMemory(memory, HEAP_BYTES);
        resetRecording();
    });

    it('passthrough-copies input when not ready', async () => {
        const proc = await loadProcessor();
        const output = makeChannels(2, FRAMES, () => 0);
        proc.process([stereo(FRAMES, 0.6)], [output]);
        for (const sample of output[0]!) {
            expect(sample).toBeCloseTo(0.6, 6);
        }
        expect(processCalls).toEqual([]);
    });

    it('advances the tail on a disconnected input and resumes fresh stereo', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        resetRecording();
        proc.process([[new Float32Array(FRAMES).fill(0.25), new Float32Array(FRAMES).fill(0.75)]], [stereo(FRAMES, 0)]);
        send(proc, {
            type: 'paramAutomation',
            paramId: 0,
            segments: [{ startFrame: 0, endFrame: 0, startValue: 0, endValue: 0.5 }],
        });
        simulateWet = true;
        const frames = FRAMES / 2;
        const output = stereo(frames, 0);
        expect(proc.process([[]], [output])).toBe(true);
        expect(processCalls).toEqual([FRAMES, frames]);
        expect(fullProcessInputs[0]).toEqual({ left: Array(FRAMES).fill(0.25), right: Array(FRAMES).fill(0.75) });
        expect(fullProcessInputs[1]).toEqual({ left: Array(frames).fill(0), right: Array(frames).fill(0) });
        expect(new RealFloat32Array(memory.buffer, OUT_LEFT_PTR, FRAMES)[frames]).toBe(0.25);
        expect(new RealFloat32Array(memory.buffer, OUT_RIGHT_PTR, FRAMES)[frames]).toBe(0.75);
        expect(paramByIdCalls).toContainEqual({ id: 0, value: 0.5 });
        expect(output).toEqual([new Float32Array(frames).fill(0.125), new Float32Array(frames).fill(0.375)]);
        simulateWet = false;
        const resumed = [new Float32Array(frames).fill(0.5), new Float32Array(frames).fill(0.25)];
        const resumedOutput = stereo(frames, 0);
        proc.process([resumed], [resumedOutput]);
        expect(resumedOutput).toEqual(resumed);
        expect(fullProcessInputs[2]).toEqual({ left: Array(frames).fill(0.5), right: Array(frames).fill(0.25) });
    });

    it('rejects a disconnected block with a short right output before touching memory or automation', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        resetRecording();
        const left = new RealFloat32Array(memory.buffer, OUT_LEFT_PTR, FRAMES).fill(0.25);
        const right = new RealFloat32Array(memory.buffer, OUT_RIGHT_PTR, FRAMES).fill(0.75);
        send(proc, {
            type: 'paramAutomation',
            paramId: 0,
            segments: [{ startFrame: 0, endFrame: 0, startValue: 0, endValue: 0.5 }],
        });
        proc.process([[]], [[new Float32Array(FRAMES), new Float32Array(FRAMES / 2)]]);
        expect(processCalls).toEqual([]);
        expect(paramByIdCalls).toEqual([]);
        expect(Array.from(left)).toEqual(Array(FRAMES).fill(0.25));
        expect(Array.from(right)).toEqual(Array(FRAMES).fill(0.75));
        expect(proc.port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ code: 'invalid-span' }));
    });

    it('ignores a nonempty input with a missing left channel', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        resetRecording();
        const input = new Array<Float32Array>(2);
        input[1] = new Float32Array(FRAMES).fill(0.5);
        proc.process([input], [stereo(FRAMES, 0)]);
        expect(processCalls).toEqual([]);
    });

    it('returns early when output has fewer than 2 channels', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        resetRecording();
        const ok = proc.process([stereo(FRAMES, 0.1)], [makeChannels(1, FRAMES, () => 0)]);
        expect(ok).toBe(true);
        expect(processCalls).toEqual([]);
    });

    it('upmixes mono input to stereo and renders through the instance', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        resetRecording();

        const mono = new Float32Array(FRAMES).fill(0.7);
        const output = makeChannels(2, FRAMES, () => 0);
        proc.process([[mono]], [output]);

        expect(processCalls).toEqual([FRAMES]);
        // process copied leftIn→outL and rightIn(==leftIn upmix)→outR.
        for (const sample of output[0]!) {
            expect(sample).toBeCloseTo(0.7, 6);
        }
        for (const sample of output[1]!) {
            expect(sample).toBeCloseTo(0.7, 6);
        }
    });

    it('faults and passthrough-copies when instance.process throws, then stops processing', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        resetRecording();
        processShouldThrow = true;

        const output = makeChannels(2, FRAMES, () => 0);
        proc.process([stereo(FRAMES, 0.3)], [output]);

        const errors = proc.port.postMessage.mock.calls.filter((c) => (c[0] as { type?: string }).type === 'error');
        expect(errors).toHaveLength(1);
        // Fault path runs passthrough after the trap.
        for (const sample of output[0]!) {
            expect(sample).toBeCloseTo(0.3, 6);
        }

        // Subsequent process() short-circuits via passthrough (faulted).
        processCalls.length = 0;
        processShouldThrow = false;
        proc.process([stereo(FRAMES, 0.3)], [makeChannels(2, FRAMES, () => 0)]);
        expect(processCalls).toEqual([]);
    });

    it('copies distinct stereo input for exactly the active left-channel length', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        resetRecording();
        const left = new Float32Array(FRAMES).fill(0.25);
        const right = new Float32Array(FRAMES * 2).fill(0.75);
        right[FRAMES] = 0.95;
        const beyondActiveRight = new RealFloat32Array(
            memory.buffer,
            OUT_RIGHT_PTR + FRAMES * Float32Array.BYTES_PER_ELEMENT,
            1
        );
        beyondActiveRight[0] = -0.5;
        const output = makeChannels(2, FRAMES);

        proc.process([[left, right]], [output]);

        expect(processInputs).toEqual([{ frames: FRAMES, leftFirst: 0.25, rightFirst: 0.75, rightLast: 0.75 }]);
        expect(output[0]).toEqual(left);
        expect(output[1]).toEqual(right.slice(0, FRAMES));
        expect(beyondActiveRight[0]).toBe(-0.5);
    });

    it('processes the full 1024-frame preallocated boundary and skips zero frames', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        resetRecording();

        proc.process([stereo(1024, 0.2)], [stereo(1024, 0)]);
        proc.process([[new Float32Array(0)]], [[new Float32Array(0), new Float32Array(0)]]);

        expect(processCalls).toEqual([1024]);
        expect(proc.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    });

    it.each(['1025 frames', 'short right input', 'short output'] as const)(
        'faults before mutating WASM input memory for %s',
        async (shape) => {
            const proc = await loadProcessor();
            send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
            resetRecording();
            proc.port.postMessage.mockClear();
            const wasmLeft = new RealFloat32Array(memory.buffer, OUT_LEFT_PTR, 1024);
            const wasmRight = new RealFloat32Array(memory.buffer, OUT_RIGHT_PTR, 1024);
            wasmLeft.fill(-0.25);
            wasmRight.fill(-0.75);
            const beforeLeft = Array.from(wasmLeft);
            const beforeRight = Array.from(wasmRight);
            const leftFrames = shape === '1025 frames' ? 1025 : FRAMES;
            const rightFrames = shape === 'short right input' ? FRAMES / 2 : leftFrames;
            const outputFrames = shape === 'short output' ? FRAMES / 2 : leftFrames;
            const input = [new Float32Array(leftFrames).fill(0.25), new Float32Array(rightFrames).fill(0.75)];
            const output = [new Float32Array(outputFrames), new Float32Array(outputFrames)];

            expect(() => proc.process([input], [output])).not.toThrow();
            expect(processCalls).toEqual([]);
            expect(paramByIdCalls).toEqual([]);
            expect(Array.from(wasmLeft)).toEqual(beforeLeft);
            expect(Array.from(wasmRight)).toEqual(beforeRight);
            const expectedLeft = new Float32Array(outputFrames);
            const expectedRight = new Float32Array(outputFrames);
            expectedLeft.set(input[0]!.subarray(0, outputFrames));
            expectedRight.set(input[1]!.subarray(0, outputFrames));
            expect(output[0]).toEqual(expectedLeft);
            expect(output[1]).toEqual(expectedRight);
            expect(proc.port.postMessage.mock.calls.filter((call) => call[0]?.type === 'error')).toEqual([
                [expect.objectContaining({ code: 'invalid-span', message: 'Audio processor failed' })],
            ]);

            proc.process([stereo(FRAMES, 0.5)], [stereo(FRAMES, 0)]);
            expect(processCalls).toEqual([]);
            expect(proc.port.postMessage.mock.calls.filter((call) => call[0]?.type === 'error')).toHaveLength(1);
        }
    );

    it('skips passthrough when bypassed with no input and no output', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        resetRecording();
        send(proc, { type: 'bypass', bypassed: true });

        // inputs[0] and outputs[0] both absent ⇒ `if (input && output)` false arm.
        // Must not throw (passthrough is skipped entirely).
        expect(proc.process([], [])).toBe(true);
        expect(processCalls).toEqual([]);
    });
});
