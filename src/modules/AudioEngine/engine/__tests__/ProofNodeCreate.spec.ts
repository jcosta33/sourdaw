import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { getProofLoudnessAlert, getProofState, proofStore, updateProofMeters } from '#/modules/Proof/stores';

import { createProofNode, type ProofMeterData } from '../ProofNode';
import { PROOF_IDX, TELEMETRY_SEQ_IDX } from '../telemetryAllocator';

const mocks = vi.hoisted(() => ({
    ensureWorkletRegistered: vi.fn(() => Promise.resolve()),
    fetchWasmModule: vi.fn(() =>
        Promise.resolve({
            module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
            commit: vi.fn(),
            release: vi.fn(),
        })
    ),
    requireSharedArrayBuffer: vi.fn(),
    allocateSlot: vi.fn(),
    releaseSlot: vi.fn(),
}));

vi.mock('#/infra/audioWorklet/workletInitShared', () => ({
    ensureWorkletRegistered: mocks.ensureWorkletRegistered,
    fetchWasmModule: mocks.fetchWasmModule,
    createReadyHandshake: vi.fn(() => ({
        promise: Promise.resolve({}),
        onMessage: (event: MessageEvent) => {
            const data = event.data as { type?: string } | undefined;
            if (data?.type === 'ready') {
                return 'ready' as const;
            }
            return 'other' as const;
        },
        isSettled: () => true,
    })),
}));

vi.mock('../pluginHostingErrors', () => ({
    requireSharedArrayBuffer: mocks.requireSharedArrayBuffer,
}));

vi.mock('../telemetryAllocator', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../telemetryAllocator')>();
    return {
        ...actual,
        telemetryAllocator: { allocateSlot: mocks.allocateSlot, releaseSlot: mocks.releaseSlot },
    };
});

vi.mock('../../worklets/proofProcessor.ts?worker&url', () => ({ default: 'proof-processor-url' }));

type FakePort = {
    postMessage: ReturnType<typeof vi.fn>;
    onmessage: ((event: MessageEvent) => void) | null;
    close: ReturnType<typeof vi.fn>;
};

const workletNodes: Array<{
    port: FakePort;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    options: AudioWorkletNodeOptions;
}> = [];

class FakeAudioWorkletNode {
    port: FakePort = { postMessage: vi.fn(), onmessage: null, close: vi.fn() };
    parameters = new Map<string, AudioParam>();
    connect = vi.fn();
    disconnect = vi.fn();
    options: AudioWorkletNodeOptions;

    constructor(_context: BaseAudioContext, _name: string, options: AudioWorkletNodeOptions) {
        this.options = options;
        workletNodes.push(this);
    }
}

const SLOT_FLOATS = TELEMETRY_SEQ_IDX + 1;

function makeSlot(): { sab: ArrayBuffer; byteOffset: number; view: Float32Array; seqView: Int32Array } {
    const sab = new ArrayBuffer(SLOT_FLOATS * 4);
    return {
        sab,
        byteOffset: 128,
        view: new Float32Array(sab),
        seqView: new Int32Array(SLOT_FLOATS),
    };
}

function makeContext(): BaseAudioContext {
    return { currentTime: 0, state: 'running', sampleRate: 48_000 } as BaseAudioContext;
}

function lastWorklet() {
    const node = workletNodes[workletNodes.length - 1];
    if (!node) {
        throw new Error('expected an AudioWorkletNode to have been constructed');
    }
    return node;
}

function paramPosts(port: FakePort): Array<Record<string, unknown>> {
    return port.postMessage.mock.calls
        .map((call) => call[0] as Record<string, unknown>)
        .filter((message) => message.type === 'param');
}

describe('createProofNode', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        workletNodes.length = 0;
        mocks.allocateSlot.mockReturnValue(null);
        vi.stubGlobal('AudioWorkletNode', FakeAudioWorkletNode);
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it('fails fast when SharedArrayBuffer support is missing', async () => {
        mocks.requireSharedArrayBuffer.mockImplementationOnce(() => {
            throw new Error('Proof requires SharedArrayBuffer');
        });

        await expect(createProofNode(makeContext())).rejects.toThrow('Proof requires SharedArrayBuffer');
        expect(mocks.ensureWorkletRegistered).not.toHaveBeenCalled();
    });

    it('registers the worklet and supplies the compiled WASM module in processor options', async () => {
        await createProofNode(makeContext());

        expect(mocks.ensureWorkletRegistered).toHaveBeenCalledTimes(1);
        const { options, port } = lastWorklet();
        expect(options.processorOptions?.wasmModule).toBeInstanceOf(WebAssembly.Module);
        const initCall = port.postMessage.mock.calls.find((call) => (call[0] as { type?: string }).type === 'init');
        expect(initCall).toEqual([{ type: 'init' }]);
    });

    // The bypass half of this case previously asserted that a write made while
    // bypassed produced *no* post — it pinned the defect AC-8 removes, and it
    // is updated here rather than deleted. The non-finite half is unchanged.
    it('posts finite params, drops non-finite values, and keeps posting while bypassed', async () => {
        const node = await createProofNode(makeContext());
        const { port } = lastWorklet();
        port.postMessage.mockClear();

        node.setParam('lim_ceiling', -0.3);
        node.setParam('lim_ceiling', Number.NaN);
        node.setParam('lim_ceiling', Number.POSITIVE_INFINITY);
        expect(paramPosts(port)).toEqual([{ type: 'param', name: 'lim_ceiling', value: -0.3 }]);

        node.setBypass(true);
        node.setParam('lim_ceiling', -1);
        expect(paramPosts(port)).toEqual([
            { type: 'param', name: 'lim_ceiling', value: -0.3 },
            { type: 'param', name: 'bypass', value: 1 },
            { type: 'param', name: 'lim_ceiling', value: -1 },
        ]);

        node.setBypass(false);
        node.setParam('input_gain', 2);
        expect(paramPosts(port).at(-1)).toEqual({ type: 'param', name: 'input_gain', value: 2 });
    });

    it('posts module reorder and integrated-reset control messages', async () => {
        const node = await createProofNode(makeContext());
        const { port } = lastWorklet();
        port.postMessage.mockClear();

        node.reorderModules([4, 3, 2, 1, 0]);
        node.resetIntegrated();

        expect(port.postMessage).toHaveBeenNthCalledWith(1, { type: 'reorder', order: [4, 3, 2, 1, 0] });
        expect(port.postMessage).toHaveBeenNthCalledWith(2, { type: 'reset_integrated' });
    });

    it('admits only output_gain as scheduled offline automation and posts valid segments', async () => {
        const node = await createProofNode(makeContext());
        const { port } = lastWorklet();
        port.postMessage.mockClear();

        expect(node.acceptsScheduledParam('output_gain')).toBe(true);
        expect(node.acceptsScheduledParam('input_gain')).toBe(false);
        expect(node.acceptsScheduledParam('lim_ceiling')).toBe(false);
        expect(node.acceptsScheduledParam('not-a-proof-parameter')).toBe(false);

        const segments = [{ startFrame: 0, endFrame: 96, startValue: 0, endValue: -24 }];
        node.scheduleParam('output_gain', segments);
        expect(port.postMessage).toHaveBeenLastCalledWith({ type: 'paramAutomation', paramId: 3, segments });

        port.postMessage.mockClear();
        node.scheduleParam('input_gain', segments);
        node.scheduleParam('output_gain', []);
        node.scheduleParam('output_gain', [{ startFrame: -1, endFrame: 96, startValue: 0, endValue: -24 }]);
        node.scheduleParam('output_gain', [{ startFrame: 96, endFrame: 0, startValue: 0, endValue: -24 }]);
        node.scheduleParam('output_gain', [{ startFrame: 0, endFrame: 96, startValue: 0, endValue: Number.NaN }]);
        expect(port.postMessage).not.toHaveBeenCalled();
    });

    it('admits the real Proof scalar namespace and rejects synthetic parameters in live mode', async () => {
        const node = await createProofNode(makeContext(), undefined, undefined, {
            trackId: 'track-1',
            deviceId: 'proof-1',
            deviceType: 'proof',
            parameterIds: [],
        });
        const { port } = lastWorklet();
        port.postMessage.mockClear();
        node.setParam('lim_ceiling', -1);
        node.setParam('not-a-proof-param', 1);
        const controls = port.postMessage.mock.calls
            .map((call) => call[0])
            .filter((message) => (message as { command?: string }).command === 'set-fallback-param');
        expect(controls).toEqual([
            expect.objectContaining({
                target: expect.objectContaining({
                    trackId: 'track-1',
                    deviceId: 'proof-1',
                    deviceType: 'proof',
                    parameterId: 'lim_ceiling',
                }),
                correlation: expect.objectContaining({ controlSequence: 1 }),
                scheduling: { targetFrame: null, deadlineFrame: null },
            }),
        ]);
    });

    it.each(['', 'x'.repeat(129)])('does not downgrade an invalid live %j target to raw controls', async (trackId) => {
        const node = await createProofNode(makeContext(), undefined, undefined, {
            trackId,
            deviceId: 'proof-1',
            deviceType: 'proof',
            parameterIds: [],
        });
        const { port } = lastWorklet();
        port.postMessage.mockClear();
        node.setParam('lim_ceiling', -1);
        node.reorderModules([0, 1, 2, 3, 4]);
        node.resetIntegrated();
        expect(port.postMessage).not.toHaveBeenCalled();
    });

    it('initializes SAB telemetry on ready and polls torn-free meter snapshots into the callback', async () => {
        const slot = makeSlot();
        mocks.allocateSlot.mockReturnValue(slot);
        const node = await createProofNode(makeContext());
        const { port } = lastWorklet();

        // Worklet signals ready → the node hands the SAB slot to the processor.
        port.onmessage?.({ data: { type: 'ready' } } as MessageEvent);
        const initSab = port.postMessage.mock.calls.find((call) => (call[0] as { type?: string }).type === 'init-sab');
        expect(initSab![0]).toEqual({ type: 'init-sab', sab: slot.sab, byteOffset: slot.byteOffset });

        // Publish a settled telemetry block (even seqlock counter).
        slot.view[PROOF_IDX.inputLufs] = -18;
        slot.view[PROOF_IDX.outputLufs] = -14;
        slot.view[PROOF_IDX.integratedLufs] = -13.5;
        slot.view[PROOF_IDX.truePeakDb] = -1.2;
        slot.view[PROOF_IDX.limiterGrDb] = -2.5;
        slot.view[PROOF_IDX.dynGr1] = -4;
        slot.view[PROOF_IDX.tap5PeakL] = 0.7;
        slot.view[PROOF_IDX.tap5PeakR] = 0.6;
        slot.view[PROOF_IDX.latency] = 256;
        slot.seqView[TELEMETRY_SEQ_IDX] = 2;

        const frames: ProofMeterData[] = [];
        node.onMeterData((data) => frames.push(data));
        vi.advanceTimersByTime(16);

        expect(frames).toHaveLength(1);
        expect(frames[0]).toMatchObject({
            inputLufs: -18,
            outputLufs: -14,
            integratedLufs: -13.5,
            truePeakDb: expect.closeTo(-1.2, 5),
            limiterGrDb: -2.5,
            latency: 256,
        });
        expect(frames[0]!.dynGr[1]).toBe(-4);
        expect(frames[0]!.tapPeaks[5]!.peakL).toBeCloseTo(0.7, 5);
        expect(frames[0]!.tapPeaks[5]!.peakR).toBeCloseTo(0.6, 5);

        // Polling keeps delivering frames every 16 ms.
        vi.advanceTimersByTime(32);
        expect(frames).toHaveLength(3);
    });

    it('delivers no meter frame for a freshly allocated zeroed slot until a settled publish arrives', async () => {
        const slot = makeSlot();
        mocks.allocateSlot.mockReturnValue(slot);
        const node = await createProofNode(makeContext());
        const { port } = lastWorklet();
        port.onmessage?.({ data: { type: 'ready' } } as MessageEvent);

        const frames: ProofMeterData[] = [];
        node.onMeterData((data) => frames.push(data));

        // A fresh slot is zero-filled with generation 0. That projection is a
        // consistent seqlock snapshot, but it is not a measurement — the
        // callback must not receive it (three 16 ms polls here).
        vi.advanceTimersByTime(48);
        expect(frames).toHaveLength(0);

        // First settled publish: even, positive generation with real values.
        slot.view[PROOF_IDX.inputLufs] = -18;
        slot.view[PROOF_IDX.outputLufs] = -12;
        slot.view[PROOF_IDX.integratedLufs] = -4;
        slot.view[PROOF_IDX.truePeakDb] = -0.5;
        slot.seqView[TELEMETRY_SEQ_IDX] = 2;
        vi.advanceTimersByTime(16);

        expect(frames).toHaveLength(1);
        expect(frames[0]).toMatchObject({
            inputLufs: -18,
            outputLufs: -12,
            integratedLufs: -4,
            truePeakDb: -0.5,
        });

        // Once settled, every poll delivers.
        vi.advanceTimersByTime(32);
        expect(frames).toHaveLength(3);
    });

    it('delivers no frame behind an open seqlock from the start; a settled publish yields only its own values', async () => {
        const slot = makeSlot();
        mocks.allocateSlot.mockReturnValue(slot);
        const node = await createProofNode(makeContext());
        const { port } = lastWorklet();
        port.onmessage?.({ data: { type: 'ready' } } as MessageEvent);

        // Odd counter = writer mid-block from the very first poll. The fields
        // sitting behind the open seqlock may be torn across two blocks and
        // must never be delivered (audit RT-2).
        slot.view[PROOF_IDX.inputLufs] = -20;
        slot.view[PROOF_IDX.latency] = 512;
        slot.seqView[TELEMETRY_SEQ_IDX] = 3;

        const frames: ProofMeterData[] = [];
        node.onMeterData((data) => frames.push(data));
        vi.advanceTimersByTime(48);
        expect(frames).toHaveLength(0);

        // The writer closes that block: the slot now holds one complete publish
        // with its own values, which is the first frame delivered.
        slot.view[PROOF_IDX.inputLufs] = -21;
        slot.view[PROOF_IDX.latency] = 384;
        slot.seqView[TELEMETRY_SEQ_IDX] = 4;
        vi.advanceTimersByTime(16);

        expect(frames).toHaveLength(1);
        expect(frames[0]).toMatchObject({ inputLufs: -21, latency: 384 });
        expect(frames.some((frame) => frame.inputLufs === -20 || frame.latency === 512)).toBe(false);
    });

    it('holds the last settled snapshot when the writer dies mid-publish', async () => {
        const slot = makeSlot();
        mocks.allocateSlot.mockReturnValue(slot);
        const node = await createProofNode(makeContext());
        const { port } = lastWorklet();
        port.onmessage?.({ data: { type: 'ready' } } as MessageEvent);

        // One good published block.
        slot.view[PROOF_IDX.inputLufs] = -18;
        slot.view[PROOF_IDX.latency] = 256;
        slot.seqView[TELEMETRY_SEQ_IDX] = 2;

        const frames: ProofMeterData[] = [];
        node.onMeterData((data) => frames.push(data));
        vi.advanceTimersByTime(16);
        expect(frames[0]!.inputLufs).toBe(-18);

        // Writer opens the seqlock, overwrites one field, and never closes it:
        // the slot now holds a genuinely torn pair (-20 with the old latency).
        slot.seqView[TELEMETRY_SEQ_IDX] = 3;
        slot.view[PROOF_IDX.inputLufs] = -20;

        vi.advanceTimersByTime(16);

        // Stale-but-consistent, not the mixed generation.
        expect(frames).toHaveLength(2);
        expect(frames[1]).toMatchObject({ inputLufs: -18, latency: 256 });
    });

    describe('unmeasured Proof loudness', () => {
        const DEVICE_ID = 'proof-device';
        const STREAMING_TARGET = { target: 'streaming' as const, targetLufs: -14 };

        beforeEach(() => {
            proofStore.set({});
        });

        afterEach(() => {
            proofStore.set({});
        });

        it('leaves fresh state unmeasured and the advice silent across pre-playback polls and reset', async () => {
            const slot = makeSlot();
            mocks.allocateSlot.mockReturnValue(slot);
            const node = await createProofNode(makeContext());
            const { port } = lastWorklet();
            port.onmessage?.({ data: { type: 'ready' } } as MessageEvent);
            node.onMeterData((data) => updateProofMeters(DEVICE_ID, data));

            // The default patch targets streaming at -14 LUFS.
            expect(getProofState(DEVICE_ID).patch).toMatchObject(STREAMING_TARGET);

            // No audio has played: no frame may reach the store, which keeps
            // its silent defaults (-100 LUFS / dBTP, rendered as -∞).
            vi.advanceTimersByTime(48);
            expect(proofStore.value?.[DEVICE_ID]).toBeUndefined();
            expect(getProofState(DEVICE_ID)).toMatchObject({
                inputLufs: -100,
                outputLufs: -100,
                integratedLufs: -100,
                truePeakDb: -100,
            });
            expect(
                getProofLoudnessAlert({
                    ...STREAMING_TARGET,
                    integratedLufs: getProofState(DEVICE_ID).integratedLufs,
                })
            ).toBeNull();

            // Reset loudness before playback posts the reset but the slot is
            // still unmeasured: the state and the advice do not move.
            port.postMessage.mockClear();
            node.resetIntegrated();
            expect(port.postMessage).toHaveBeenCalledWith({ type: 'reset_integrated' });
            vi.advanceTimersByTime(48);
            expect(proofStore.value?.[DEVICE_ID]).toBeUndefined();
            expect(getProofState(DEVICE_ID)).toMatchObject({
                inputLufs: -100,
                outputLufs: -100,
                integratedLufs: -100,
                truePeakDb: -100,
            });
            expect(
                getProofLoudnessAlert({
                    ...STREAMING_TARGET,
                    integratedLufs: getProofState(DEVICE_ID).integratedLufs,
                })
            ).toBeNull();
        });

        it('raises the existing streaming turn-down advice from a measured publish and clears it after reset', async () => {
            const slot = makeSlot();
            mocks.allocateSlot.mockReturnValue(slot);
            const node = await createProofNode(makeContext());
            const { port } = lastWorklet();
            port.onmessage?.({ data: { type: 'ready' } } as MessageEvent);
            node.onMeterData((data) => updateProofMeters(DEVICE_ID, data));

            // A genuinely measured publish: integrated -4 LUFS on the default
            // streaming target at -14 LUFS.
            slot.view[PROOF_IDX.inputLufs] = -18;
            slot.view[PROOF_IDX.outputLufs] = -12;
            slot.view[PROOF_IDX.integratedLufs] = -4;
            slot.view[PROOF_IDX.truePeakDb] = -0.5;
            slot.view[PROOF_IDX.lra] = 5;
            slot.seqView[TELEMETRY_SEQ_IDX] = 2;
            vi.advanceTimersByTime(16);

            const measured = getProofState(DEVICE_ID);
            expect(measured.integratedLufs).toBe(-4);
            expect(
                getProofLoudnessAlert({
                    ...STREAMING_TARGET,
                    integratedLufs: measured.integratedLufs,
                })
            ).toEqual({
                message: 'Your master at -4.0 LUFS will be turned down by 10.0 dB on streaming platforms.',
                advice: 'Consider targeting -14 LUFS.',
            });

            // Reset loudness after playback posts the engine reset, whose
            // next publish is the silent defaults for integrated, true peak
            // and LRA: -100 LUFS / -100 dBTP / 0 LU.
            port.postMessage.mockClear();
            node.resetIntegrated();
            expect(port.postMessage).toHaveBeenCalledWith({ type: 'reset_integrated' });
            slot.view[PROOF_IDX.integratedLufs] = -100;
            slot.view[PROOF_IDX.truePeakDb] = -100;
            slot.view[PROOF_IDX.lra] = 0;
            slot.seqView[TELEMETRY_SEQ_IDX] = 4;
            vi.advanceTimersByTime(16);

            const reset = getProofState(DEVICE_ID);
            expect(reset.integratedLufs).toBe(-100);
            expect(reset.truePeakDb).toBe(-100);
            expect(reset.lra).toBe(0);
            expect(
                getProofLoudnessAlert({
                    ...STREAMING_TARGET,
                    integratedLufs: reset.integratedLufs,
                })
            ).toBeNull();
        });
    });

    it('skips SAB wiring entirely when no telemetry slot is available', async () => {
        mocks.allocateSlot.mockReturnValue(null);
        const node = await createProofNode(makeContext());
        const { port } = lastWorklet();

        port.onmessage?.({ data: { type: 'ready' } } as MessageEvent);

        expect(port.postMessage.mock.calls.some((call) => (call[0] as { type?: string }).type === 'init-sab')).toBe(
            false
        );

        const frames: ProofMeterData[] = [];
        node.onMeterData((data) => frames.push(data));
        vi.advanceTimersByTime(64);
        expect(frames).toHaveLength(0);
    });

    it('forwards latency-changed worklet messages to the latency callback', async () => {
        const node = await createProofNode(makeContext());
        const { port } = lastWorklet();
        const latencies: number[] = [];
        node.onLatencyChanged((latency) => latencies.push(latency));

        port.onmessage?.({ data: { type: 'latency-changed', latency: 128 } } as MessageEvent);
        port.onmessage?.({ data: { type: 'latency-changed', latency: 'bogus' } } as MessageEvent);

        expect(latencies).toEqual([128]);
    });

    it('connect and disconnect delegate to the worklet node, swallowing detached disconnects', async () => {
        const node = await createProofNode(makeContext());
        const worklet = lastWorklet();
        const destination = {} as AudioNode;

        node.connect(destination);
        expect(worklet.connect).toHaveBeenCalledWith(destination);

        worklet.disconnect.mockImplementation(() => {
            throw new Error('already disconnected');
        });
        expect(() => node.disconnect()).not.toThrow();
    });

    it('destroy stops polling, releases the telemetry slot, and closes the port', async () => {
        const slot = makeSlot();
        mocks.allocateSlot.mockReturnValue(slot);
        const node = await createProofNode(makeContext());
        const worklet = lastWorklet();
        worklet.port.onmessage?.({ data: { type: 'ready' } } as MessageEvent);
        slot.seqView[TELEMETRY_SEQ_IDX] = 2;

        const frames: ProofMeterData[] = [];
        node.onMeterData((data) => frames.push(data));
        vi.advanceTimersByTime(16);
        expect(frames).toHaveLength(1);

        node.destroy();

        expect(mocks.releaseSlot).toHaveBeenCalledWith(slot.byteOffset);
        expect(worklet.disconnect).toHaveBeenCalled();
        expect(worklet.port.close).toHaveBeenCalledTimes(1);
        // The 16 ms poll is gone — no further frames arrive.
        vi.advanceTimersByTime(64);
        expect(frames).toHaveLength(1);
    });

    // ── SPEC-offline-live-collapse AC-8 ───────────────────────────────────
    //
    // `setParam` used to be guarded by `if (!bypassed && …)`, and `setBypass`
    // only flipped the flag — there was no replay on un-bypass. Meanwhile
    // `TrackNode.updateParam` forwards writes regardless of bypass state and
    // `updateBypass` routes the device out without rebuilding the node, so a
    // parameter changed while Proof was bypassed was lost for the whole
    // session: the UI and the document showed the new value and the worklet
    // kept the old one.
    //
    // **This changes the monitor, not the export.** The offline node is built
    // fresh from `parameterValues`, so the bounce was already correct and
    // playback was the wrong leg. The fix moves live onto offline.
    //
    // ProofNode was the only device in `engine/` that gated writes this way —
    // Gluten, Bacteria, Crust, Grinder and the rest all forward on
    // `Number.isFinite(value)` alone. Bypass is a signal-path decision, not a
    // parameter gate.
    describe('parameter writes while bypassed', () => {
        it('forwards a parameter write that arrives while the device is bypassed', async () => {
            const node = await createProofNode(makeContext());
            const worklet = lastWorklet();
            worklet.port.postMessage.mockClear();

            node.setBypass(true);
            node.setParam('lim_ceiling', -0.3);

            expect(paramPosts(worklet.port)).toContainEqual({
                type: 'param',
                name: 'lim_ceiling',
                value: -0.3,
            });
        });

        it('runs the value written under bypass once the device is un-bypassed', async () => {
            const node = await createProofNode(makeContext());
            const worklet = lastWorklet();

            node.setBypass(true);
            node.setParam('lim_ceiling', -0.3);
            worklet.port.postMessage.mockClear();
            node.setBypass(false);

            // Un-bypass posts the bypass flag and nothing else: the ceiling is
            // already in the worklet because the write was forwarded when it
            // happened. A replay-on-un-bypass implementation would also pass
            // the assertion above, so this pins which of the two shipped —
            // and forwarding is the one that also fixes automation writing
            // into a bypassed Proof, which no un-bypass event ever follows.
            expect(paramPosts(worklet.port)).toEqual([{ type: 'param', name: 'bypass', value: 0 }]);
        });

        it('still refuses a non-finite value, bypassed or not', async () => {
            const node = await createProofNode(makeContext());
            const worklet = lastWorklet();
            worklet.port.postMessage.mockClear();

            node.setBypass(true);
            node.setParam('lim_ceiling', Number.NaN);
            node.setBypass(false);
            node.setParam('lim_ceiling', Number.POSITIVE_INFINITY);

            expect(paramPosts(worklet.port).filter((message) => message.name === 'lim_ceiling')).toEqual([]);
        });
    });
});
