import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { logger } from '#/infra/logger/appLogger';

import { GRINDER_AUDIO_PARAM_NAMES, isGrinderAudioParam } from '../../models/GrinderRuntimeControl';
import { getGrinderTimedParameterName } from '../../models/GrinderTimedParameterControl';
import { type RuntimeGrinderPreset } from '../../models/RuntimeGrinderPreset';
import { createGrinderNode, isGrinderDevice } from '../GrinderNode';
import { GRINDER_IDX, TELEMETRY_SEQ_IDX } from '../telemetryAllocator';

// Mock the worklet-init helpers so createGrinderNode resolves without a real
// AudioContext / worklet module / WASM fetch. The ready handshake resolves
// immediately so the factory's `await` chain completes.
vi.mock('#/infra/audioWorklet/workletInitShared', () => ({
    ensureWorkletRegistered: vi.fn().mockResolvedValue(undefined),
    fetchWasmModule: vi.fn().mockResolvedValue({
        module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
        commit: vi.fn(),
        release: vi.fn(),
    }),
    createReadyHandshake: vi.fn(() => ({
        promise: Promise.resolve({}),
        onMessage: () => 'other' as const,
        reject: () => 'late' as const,
        isSettled: () => true,
    })),
}));

// SAB requirement is satisfied in the test environment; make it a no-op so the
// factory does not throw before reaching setParam.
vi.mock('../pluginHostingErrors', () => ({
    requireSharedArrayBuffer: vi.fn(),
}));

// No telemetry slot by default; individual tests override allocateSlot to
// exercise the slot-present branches (init-sab post, meter polling).
vi.mock('../telemetryAllocator', async () => {
    const actual = await vi.importActual<typeof import('../telemetryAllocator')>('../telemetryAllocator');
    return { ...actual, telemetryAllocator: { allocateSlot: vi.fn(() => null), releaseSlot: vi.fn() } };
});

vi.mock('../../worklets/grinderProcessor.ts?worker&url', () => ({ default: 'grinder-processor-url' }));

describe('isGrinderDevice', () => {
    it('should return true only for the grinder device type string', () => {
        expect(isGrinderDevice('grinder')).toBe(true);
        expect(isGrinderDevice('proof')).toBe(false);
    });
});

describe('createGrinderNode', () => {
    let postMessage: ReturnType<typeof vi.fn>;
    let disconnect: ReturnType<typeof vi.fn>;
    let connect: ReturnType<typeof vi.fn>;
    let close: ReturnType<typeof vi.fn>;
    let resume: ReturnType<typeof vi.fn>;

    beforeEach(async () => {
        postMessage = vi.fn();
        disconnect = vi.fn();
        connect = vi.fn();
        close = vi.fn();
        resume = vi.fn().mockResolvedValue(undefined);

        class FakeWorkletNode {
            port = { postMessage, onmessage: null as ((e: MessageEvent) => void) | null, close };
            parameters = new Map<string, unknown>();
            connect = connect;
            disconnect = disconnect;
        }
        vi.stubGlobal('AudioWorkletNode', FakeWorkletNode);
        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValue({ ok: true, status: 200, arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)) })
        );

        const { telemetryAllocator } = await import('../telemetryAllocator');
        vi.mocked(telemetryAllocator.allocateSlot).mockReturnValue(null);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.clearAllMocks();
    });

    function makeCtx(state: 'running' | 'suspended' = 'running') {
        class FakeAudioContext extends EventTarget {
            state = state;
            currentTime = 0;
            resume = resume;
        }
        vi.stubGlobal('AudioContext', FakeAudioContext);
        return new FakeAudioContext() as unknown as BaseAudioContext;
    }

    const presetTarget = {
        trackId: 'track-1',
        deviceId: 'grinder-1',
        deviceType: 'grinder',
        parameterIds: ['channel'],
    };
    const presetInput = {
        parameters: [
            { parameterId: 'gain', value: 9 },
            { parameterId: 'channel', value: 2 },
        ],
        overrides: [{ parameterId: 'gain', value: 2.5 }],
        neural: { neuralModelMode: 'builtin' },
    };

    function postedPreset(): RuntimeGrinderPreset {
        const group = postMessage.mock.calls.find(
            ([value]) => (value as { command?: string }).command === 'apply-grinder-preset'
        )?.[0] as RuntimeGrinderPreset | undefined;
        if (!group) {
            throw new Error('The node did not post a grouped preset');
        }
        return group;
    }

    function replyToPreset(group: RuntimeGrinderPreset, overrides: Record<string, unknown> = {}): MessageEvent {
        return new MessageEvent('message', {
            data: {
                schemaVersion: 1,
                type: 'grinder-preset-result',
                target: group.target,
                correlation: group.correlation,
                status: 'installed',
                latency: 96,
                ...overrides,
            },
        });
    }

    async function createLivePresetNode(ctx = makeCtx()) {
        const node = await createGrinderNode(ctx, undefined, undefined, presetTarget);
        const { applyPreset } = node;
        if (!applyPreset) {
            throw new Error('The bound live node did not expose grouped presets');
        }
        postMessage.mockClear();
        return { node, applyPreset };
    }

    it('flushes older scalar writes and posts one correlated group before later manual writes', async () => {
        vi.stubGlobal(
            'requestAnimationFrame',
            vi.fn(() => 13)
        );
        vi.stubGlobal('cancelAnimationFrame', vi.fn());
        const node = await createGrinderNode(makeCtx(), undefined, undefined, presetTarget);
        const applyPreset = node.applyPreset;
        if (!applyPreset) {
            throw new Error('The bound live node did not expose grouped presets');
        }
        const setTargetAtTime = vi.fn();
        (node.workletNode.parameters as Map<string, unknown>).set('gain', { setTargetAtTime });
        const latency = vi.fn();
        node.onLatencyChanged(latency);
        postMessage.mockClear();

        node.setParam('channel', 1);
        const installed = applyPreset(presetInput);
        const group = postedPreset();
        node.setParam('gain', 6);

        expect(postMessage.mock.calls.map(([message]) => (message as { command?: string }).command)).toEqual([
            'set-fallback-param',
            'apply-grinder-preset',
            'set-fallback-param',
        ]);
        expect(group).toMatchObject({
            parameters: presetInput.parameters,
            overrides: presetInput.overrides,
            resetParameterIds: [],
        });
        node.workletNode.port.onmessage?.(
            replyToPreset(group, {
                correlation: { ...group.correlation, workletGeneration: group.correlation.workletGeneration + 1 },
            })
        );
        expect(latency).not.toHaveBeenCalled();
        const reply = replyToPreset(group);
        node.workletNode.port.onmessage?.(reply);
        node.workletNode.port.onmessage?.(reply);
        await installed;
        expect(latency).toHaveBeenCalledExactlyOnceWith(96);

        setTargetAtTime.mockClear();
        node.setParam('gain', 7);
        expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ value: 7 }));
        expect(setTargetAtTime).not.toHaveBeenCalled();
    });

    it('queues unique native tickets for explicit equal-time a-rate writes before and after adoption', async () => {
        const ctx = Object.assign(makeCtx(), { sampleRate: 48_000 });
        const node = await createGrinderNode(ctx, undefined, undefined, presetTarget);
        const applyPreset = node.applyPreset;
        if (!applyPreset) {
            throw new Error('The bound live node did not expose grouped presets');
        }
        const params = node.workletNode.parameters as Map<string, unknown>;
        const setTargetAtTime = vi.fn();
        const setValueAtTime = vi.fn();
        params.set('gain', { setTargetAtTime });
        params.set(getGrinderTimedParameterName('gain'), { setValueAtTime });
        postMessage.mockClear();

        node.setParam('gain', 4, 48_000);
        node.setParam('gain', 4, 48_000);
        const installed = applyPreset(presetInput);
        node.workletNode.port.onmessage?.(replyToPreset(postedPreset()));
        await installed;
        node.setParam('gain', 4, 48_000);

        expect(setValueAtTime.mock.calls.map(([, time]) => time)).toEqual([1, 1, 1]);
        expect(new Set(setValueAtTime.mock.calls.map(([ticket]) => ticket)).size).toBe(3);
        expect(setTargetAtTime.mock.calls).toEqual([
            [4, 1, 0.01],
            [4, 1, 0.01],
        ]);
        expect(postMessage).toHaveBeenCalledTimes(1);
    });

    it('keeps the acknowledged latency through an older meter frame and accepts a later publication', async () => {
        const { telemetryAllocator } = await import('../telemetryAllocator');
        const sab = new SharedArrayBuffer(128);
        const view = new Float32Array(sab);
        const seqView = new Int32Array(sab);
        vi.mocked(telemetryAllocator.allocateSlot).mockReturnValueOnce({ sab, byteOffset: 0, view, seqView });
        let poll: FrameRequestCallback | undefined;
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
            poll = callback;
            return 1;
        });
        vi.stubGlobal('cancelAnimationFrame', vi.fn());
        const node = await createGrinderNode(makeCtx(), undefined, undefined, presetTarget);
        const applyPreset = node.applyPreset;
        if (!applyPreset) {
            throw new Error('The bound live node did not expose grouped presets');
        }
        const latency = vi.fn();
        const meter = vi.fn();
        node.onLatencyChanged(latency);
        node.onMeterData(meter);
        view[GRINDER_IDX.latency] = 64;
        Atomics.store(seqView, TELEMETRY_SEQ_IDX, 2);
        poll?.(0);
        expect(latency).toHaveBeenCalledWith(64);

        const installed = applyPreset(presetInput);
        node.workletNode.port.onmessage?.(replyToPreset(postedPreset()));
        await installed;
        poll?.(1);
        expect(latency.mock.calls).toEqual([[64], [96]]);
        expect(meter).toHaveBeenLastCalledWith(expect.objectContaining({ latency: 96 }));

        view[GRINDER_IDX.latency] = 128;
        Atomics.store(seqView, TELEMETRY_SEQ_IDX, 4);
        poll?.(2);
        expect(latency.mock.calls).toEqual([[64], [96], [128]]);
        expect(meter).toHaveBeenLastCalledWith(expect.objectContaining({ latency: 128 }));
    });

    it('applies an immediate group and later manual writes without the optional timed carrier', async () => {
        vi.stubGlobal('SharedArrayBuffer', undefined);
        const ctx = Object.assign(makeCtx(), { sampleRate: 48_000, currentTime: 0 });
        const node = await createGrinderNode(ctx, undefined, undefined, presetTarget);
        const applyPreset = node.applyPreset;
        if (!applyPreset) {
            throw new Error('The bound live node did not expose grouped presets');
        }
        const setTargetAtTime = vi.fn();
        (node.workletNode.parameters as Map<string, unknown>).set('gain', { setTargetAtTime });
        postMessage.mockClear();

        node.setParam('gain', 5, 48_000);
        expect(setTargetAtTime).toHaveBeenCalledExactlyOnceWith(5, 1, 0.01);
        await expect(applyPreset(presetInput)).rejects.toThrow('untracked timed write');
        expect(postMessage).not.toHaveBeenCalled();

        ctx.currentTime = 1.5;
        const installed = applyPreset(presetInput);
        node.workletNode.port.onmessage?.(replyToPreset(postedPreset()));
        await installed;

        node.setParam('gain', 7);
        expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ value: 7 }));
        expect(() => node.setParam('gain', 8, 96_000)).toThrow('Grinder timed control is unavailable');
        expect(setTargetAtTime).toHaveBeenCalledTimes(1);
    });

    it('settles a matched refusal without adopting the a-rate control and rejects pending work on close', async () => {
        const node = await createGrinderNode(makeCtx(), undefined, undefined, presetTarget);
        const applyPreset = node.applyPreset;
        if (!applyPreset) {
            throw new Error('The bound live node did not expose grouped presets');
        }
        const setTargetAtTime = vi.fn();
        (node.workletNode.parameters as Map<string, unknown>).set('gain', { setTargetAtTime });
        postMessage.mockClear();
        const refused = expect(applyPreset(presetInput)).rejects.toThrow('NAM refused');
        node.workletNode.port.onmessage?.(replyToPreset(postedPreset(), { status: 'refused', reason: 'NAM refused' }));
        await refused;
        node.setParam('gain', 7);
        expect(setTargetAtTime).toHaveBeenCalledExactlyOnceWith(7, 0, 0.01);

        const onClose = expect(applyPreset(presetInput)).rejects.toThrow(
            'GrinderNode destroyed during preset installation'
        );
        node.destroy();
        await onClose;
        await expect(applyPreset(presetInput)).rejects.toThrow('Grinder preset requires an open, bound live target');
    });

    it('bounds pending installations and rejects them when the audio context closes', async () => {
        const ctx = makeCtx();
        const { node, applyPreset } = await createLivePresetNode(ctx);
        const latency = vi.fn();
        node.onLatencyChanged(latency);
        const pending = Array.from({ length: 16 }, () => applyPreset(presetInput));
        const closed = Promise.all(
            pending.map((request) =>
                expect(request).rejects.toThrow('Grinder preset target closed before installation was acknowledged')
            )
        );
        await expect(applyPreset(presetInput)).rejects.toThrow('Grinder preset reply capacity exhausted');
        expect(postMessage).toHaveBeenCalledTimes(16);

        Object.assign(ctx, { state: 'closed' });
        ctx.dispatchEvent(new Event('statechange'));
        await closed;
        node.workletNode.port.onmessage?.(replyToPreset(postedPreset()));
        expect(latency).not.toHaveBeenCalled();
    });

    it('keeps both parameter carriers after a reply timeout until a current installation is acknowledged', async () => {
        const { node, applyPreset } = await createLivePresetNode();
        const setTargetAtTime = vi.fn();
        (node.workletNode.parameters as Map<string, unknown>).set('gain', { setTargetAtTime });
        const latency = vi.fn();
        node.onLatencyChanged(latency);
        vi.useFakeTimers();
        try {
            const timedOut = expect(applyPreset(presetInput)).rejects.toThrow('installation acknowledgement timed out');
            const expired = postedPreset();
            node.workletNode.port.onmessage?.(replyToPreset(expired, { correlation: null }));
            node.workletNode.port.onmessage?.(replyToPreset(expired, { latency: -1 }));
            await vi.advanceTimersByTimeAsync(5_000);
            await timedOut;

            node.workletNode.port.onmessage?.(replyToPreset(expired));
            expect(latency).not.toHaveBeenCalled();
            node.setParam('gain', 6);
            expect(postMessage).toHaveBeenLastCalledWith(
                expect.objectContaining({ command: 'set-fallback-param', value: 6 })
            );
            expect(setTargetAtTime).toHaveBeenCalledExactlyOnceWith(6, 0, 0.01);

            postMessage.mockClear();
            const installed = applyPreset(presetInput);
            node.workletNode.port.onmessage?.(replyToPreset(postedPreset()));
            await installed;
            expect(latency).toHaveBeenCalledExactlyOnceWith(96);
            node.setParam('gain', 7);
            expect(postMessage).toHaveBeenLastCalledWith(
                expect.objectContaining({ command: 'set-fallback-param', value: 7 })
            );
            expect(setTargetAtTime).toHaveBeenCalledTimes(1);
        } finally {
            node.destroy();
            vi.useRealTimers();
        }
    });

    it('refuses a malformed preset and allows a failed port post to retry on the same sequence', async () => {
        const { node, applyPreset } = await createLivePresetNode();
        await expect(
            applyPreset({ ...presetInput, parameters: [{ parameterId: 'gain', value: Number.NaN }] })
        ).rejects.toThrow('Runtime Grinder preset scalar vectors are invalid');
        expect(postMessage).not.toHaveBeenCalled();

        postMessage.mockImplementationOnce(() => {
            throw new Error('Preset could not be sent');
        });
        await expect(applyPreset(presetInput)).rejects.toThrow('Preset could not be sent');
        const failed = postedPreset();
        postMessage.mockClear();

        const installed = applyPreset(presetInput);
        const retry = postedPreset();
        expect(retry).toStrictEqual(failed);
        node.workletNode.port.onmessage?.(replyToPreset(retry));
        await installed;
    });

    it('should resume the context only when it starts out suspended', async () => {
        await createGrinderNode(makeCtx('suspended'));
        expect(resume).toHaveBeenCalledTimes(1);

        resume.mockClear();
        await createGrinderNode(makeCtx('running'));
        expect(resume).not.toHaveBeenCalled();
    });

    it('should propagate a shared WASM module load failure', async () => {
        const { fetchWasmModule } = await import('#/infra/audioWorklet/workletInitShared');
        vi.mocked(fetchWasmModule).mockRejectedValueOnce(new Error('Failed to fetch WASM: 500'));

        await expect(createGrinderNode(makeCtx())).rejects.toThrow('Failed to fetch WASM: 500');
    });

    it('should guard on SharedArrayBuffer availability and post init-sab only when a slot was allocated', async () => {
        const { requireSharedArrayBuffer } = await import('../pluginHostingErrors');
        const { telemetryAllocator } = await import('../telemetryAllocator');

        await createGrinderNode(makeCtx());
        expect(requireSharedArrayBuffer).toHaveBeenCalledWith('Grinder');
        expect(postMessage.mock.calls.some((c) => (c[0] as { type?: string }).type === 'init-sab')).toBe(false);

        vi.mocked(telemetryAllocator.allocateSlot).mockReturnValueOnce({
            sab: {} as SharedArrayBuffer,
            byteOffset: 64,
            view: new Float32Array(32),
            seqView: new Int32Array(32),
        });
        postMessage.mockClear();

        await createGrinderNode(makeCtx());

        expect(postMessage).toHaveBeenCalledWith({ type: 'init-sab', sab: expect.anything(), byteOffset: 64 });
    });

    it('compiles a neural patch only for an initialized target and shares its sequence with fallback controls', async () => {
        const node = await createGrinderNode(makeCtx(), undefined, undefined, {
            trackId: 'track-1',
            deviceId: 'grinder-1',
            deviceType: 'grinder',
            parameterIds: ['cabIrSlot'],
        });
        const initialization = postMessage.mock.calls.find(
            (call) => (call[0] as { command?: string }).command === 'initialize-fallback-control'
        )?.[0];
        expect(initialization).toEqual({
            schemaVersion: 1,
            command: 'initialize-fallback-control',
            target: {
                trackId: 'track-1',
                deviceId: 'grinder-1',
                deviceType: 'grinder',
                parameterIds: ['cabIrSlot', 'bypass'],
                allowUncapturedImmediate: true,
            },
            correlation: { workletGeneration: expect.any(Number) },
        });
        expect(Object.isFrozen(initialization)).toBe(true);
        expect(Object.isFrozen((initialization as { target: unknown }).target)).toBe(true);
        postMessage.mockClear();

        node.setPatch({ neuralModelMode: 'builtin' });
        const patch = postMessage.mock.calls.find(
            (call) => (call[0] as { command?: string }).command === 'apply-grinder-neural-patch'
        )?.[0];
        expect(patch).toEqual({
            schemaVersion: 1,
            command: 'apply-grinder-neural-patch',
            target: { trackId: 'track-1', deviceId: 'grinder-1', deviceType: 'grinder' },
            patch: { neuralModelMode: 'builtin' },
            correlation: { workletGeneration: expect.any(Number), controlSequence: 1 },
            scheduling: { targetFrame: null, deadlineFrame: null },
        });
        expect(Object.isFrozen(patch)).toBe(true);

        node.setBypass(true);
        expect(postMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                schemaVersion: 1,
                command: 'set-fallback-param',
                target: {
                    trackId: 'track-1',
                    deviceId: 'grinder-1',
                    deviceType: 'grinder',
                    parameterId: 'bypass',
                },
                value: 1,
                correlation: {
                    workletGeneration: expect.any(Number),
                    controlSequence: 2,
                },
            })
        );

        node.setBypass(false);
        expect(postMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                schemaVersion: 1,
                command: 'set-fallback-param',
                target: expect.objectContaining({ parameterId: 'bypass' }),
                value: 0,
                correlation: expect.objectContaining({ controlSequence: 3 }),
            })
        );
    });

    it('ramps a named AudioParam directly when the worklet exposes it', async () => {
        const node = await createGrinderNode(makeCtx(), undefined, undefined, {
            trackId: 'track-1',
            deviceId: 'grinder-1',
            deviceType: 'grinder',
            parameterIds: ['cabIrSlot'],
        });
        postMessage.mockClear();
        // Inject a real AudioParam-backed slot so setParam takes the
        // `node.parameters.get(name)` path (setTargetAtTime) instead of the
        // message-port coalescing path.
        const setTarget = vi.fn();
        (node.workletNode.parameters as Map<string, unknown>).set('gain', { setTargetAtTime: setTarget });

        node.setParam('gain', 0.7);

        expect(setTarget).toHaveBeenCalledWith(0.7, 0, 0.01);
        // The message-port path was NOT taken.
        expect(postMessage).not.toHaveBeenCalled();
    });

    it('schedules an AudioParam from its sample frame and clamps past frames to the current context time', async () => {
        const ctx = makeCtx() as BaseAudioContext & { currentTime: number; sampleRate: number };
        Object.assign(ctx, { currentTime: 1.5, sampleRate: 48_000 });
        const node = await createGrinderNode(ctx, undefined, undefined, {
            trackId: 'track-1',
            deviceId: 'grinder-1',
            deviceType: 'grinder',
            parameterIds: ['gain'],
        });
        const setTarget = vi.fn();
        (node.workletNode.parameters as Map<string, unknown>).set('gain', { setTargetAtTime: setTarget });

        node.setParam('gain', 0.7, 96_000);
        node.setParam('gain', 0.2, 48_000);

        expect(setTarget).toHaveBeenNthCalledWith(1, 0.7, 2, 0.01);
        expect(setTarget).toHaveBeenNthCalledWith(2, 0.2, 1.5, 0.01);
    });

    it('drops a non-finite setParam value without touching the param or port', async () => {
        const node = await createGrinderNode(makeCtx());
        postMessage.mockClear();
        const setTarget = vi.fn();
        (node.workletNode.parameters as Map<string, unknown>).set('gain', { setTargetAtTime: setTarget });

        node.setParam('gain', Number.NaN);
        node.setParam('gain', Number.POSITIVE_INFINITY);

        expect(setTarget).not.toHaveBeenCalled();
        expect(postMessage).not.toHaveBeenCalled();
    });

    it('exposes exactly the contract AudioParams to offline automation', async () => {
        const node = await createGrinderNode(makeCtx());
        const parameters = node.workletNode.parameters as Map<string, unknown>;
        const contractParams = GRINDER_AUDIO_PARAM_NAMES.map((name) => {
            const param = { name } as unknown as AudioParam;
            parameters.set(name, param);
            return [name, param] as const;
        });
        expect(contractParams).toHaveLength(11);

        const nonContractParam = { name: 'bright' } as unknown as AudioParam;
        parameters.set('bright', nonContractParam);
        const timedName = getGrinderTimedParameterName('gain');
        const timedParam = { name: timedName } as unknown as AudioParam;
        parameters.set(timedName, timedParam);

        const resolve = node.offlineAutomationParam;
        if (!resolve) {
            throw new Error('The Grinder node did not expose its offline AudioParam surface');
        }
        for (const [name, param] of contractParams) {
            expect(resolve(name)).toBe(param);
            expect(isGrinderAudioParam(name)).toBe(true);
        }
        expect(resolve('bright')).toBeNull();
        expect(resolve(timedName)).toBeNull();
        expect(isGrinderAudioParam('bright')).toBe(false);
        expect(isGrinderAudioParam(timedName)).toBe(false);

        parameters.delete('gain');
        expect(resolve('gain')).toBeNull();
    });

    it('drops an unbound fallback parameter instead of posting the legacy raw port message', async () => {
        vi.stubGlobal('requestAnimationFrame', undefined);
        const node = await createGrinderNode(makeCtx());
        postMessage.mockClear();

        node.setParam('unknown-fallback-param', 0.5);

        expect(postMessage).not.toHaveBeenCalled();
    });

    it('drops an unbound neural patch instead of posting the legacy raw port message', async () => {
        const node = await createGrinderNode(makeCtx());
        postMessage.mockClear();

        node.setPatch({ neuralModelMode: 'builtin' });

        expect(postMessage).not.toHaveBeenCalled();
    });

    it('drops live setPatch without posting or flushing pending params after destroy or when the context is closed', async () => {
        const raf = vi.fn(() => 17);
        const cancelRaf = vi.fn();
        vi.stubGlobal('requestAnimationFrame', raf);
        vi.stubGlobal('cancelAnimationFrame', cancelRaf);

        const destroyedNode = await createGrinderNode(makeCtx(), undefined, undefined, presetTarget);
        destroyedNode.destroy();
        postMessage.mockClear();
        cancelRaf.mockClear();

        destroyedNode.setPatch({ neuralModelMode: 'builtin' });
        expect(postMessage).not.toHaveBeenCalled();
        expect(cancelRaf).not.toHaveBeenCalled();

        const closedCtx = makeCtx();
        const closedNode = await createGrinderNode(closedCtx, undefined, undefined, presetTarget);
        closedNode.setParam('channel', 2);
        expect(raf).toHaveBeenCalledTimes(1);
        postMessage.mockClear();
        cancelRaf.mockClear();

        Object.assign(closedCtx, { state: 'closed' });
        closedNode.setPatch({ neuralModelMode: 'builtin' });

        expect(postMessage).not.toHaveBeenCalled();
        expect(cancelRaf).not.toHaveBeenCalled();
    });

    it('delivers builtin neuralModelSlot atomically via setPatch even when reloaded imported target parameterIds omit neuralModelSlot', async () => {
        const node = await createGrinderNode(makeCtx(), undefined, undefined, {
            trackId: 'track-1',
            deviceId: 'grinder-reloaded-nam',
            deviceType: 'grinder',
            parameterIds: ['neuralModelMode', 'neuralCustomOutputTrim'],
        });
        postMessage.mockClear();

        // Standalone setParam('neuralModelSlot', 0) is dropped because neuralModelSlot is source-sensitive and absent from captured parameterIds.
        node.setParam('neuralModelSlot', 0);
        expect(postMessage).not.toHaveBeenCalled();

        // Carrying neuralModelSlot on the builtin structured neural patch delivers slot 0 atomically to the worklet.
        node.setPatch({ neuralModelMode: 'builtin', neuralModelSlot: 0 });
        expect(postMessage).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                command: 'apply-grinder-neural-patch',
                patch: { neuralModelMode: 'builtin', neuralModelSlot: 0 },
            })
        );
    });

    it('posts offline controls immediately even when animation frames are available', async () => {
        makeCtx();
        class FakeOfflineAudioContext {
            currentTime = 0;
            sampleRate = 48_000;
            state = 'suspended';
        }
        vi.stubGlobal('OfflineAudioContext', FakeOfflineAudioContext);
        const raf = vi.fn();
        vi.stubGlobal('requestAnimationFrame', raf);
        const target = {
            trackId: 'offline-grinder-track',
            deviceId: 'offline-grinder',
            deviceType: 'grinder',
            parameterIds: ['neuralCustomOutputTrim'],
        };
        const node = await createGrinderNode(
            new FakeOfflineAudioContext() as unknown as OfflineAudioContext,
            undefined,
            undefined,
            target
        );
        expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: 'initialize-fallback-control' }));
        postMessage.mockClear();

        node.setParam('neuralCustomOutputTrim', 0.2);

        expect(raf).not.toHaveBeenCalled();
        expect(postMessage).toHaveBeenCalledTimes(1);
        expect(postMessage).toHaveBeenCalledWith({
            schemaVersion: 1,
            command: 'set-fallback-param',
            target: {
                trackId: target.trackId,
                deviceId: target.deviceId,
                deviceType: target.deviceType,
                parameterId: 'neuralCustomOutputTrim',
            },
            value: 0.2,
            correlation: { workletGeneration: expect.any(Number), controlSequence: 1 },
            scheduling: { targetFrame: null, deadlineFrame: null },
        });
    });

    it('rejects applyOfflineNeuralPatch after completeOfflineSetup begins, after destroy/fault, and on invalid patches', async () => {
        makeCtx();
        class FakeOfflineAudioContext {
            currentTime = 0;
            sampleRate = 48_000;
            state = 'suspended';
        }
        vi.stubGlobal('OfflineAudioContext', FakeOfflineAudioContext);
        const target = {
            trackId: 'offline-grinder-track',
            deviceId: 'offline-grinder',
            deviceType: 'grinder',
            parameterIds: ['neuralCustomOutputTrim'],
        };

        const invalidNode = await createGrinderNode(
            new FakeOfflineAudioContext() as unknown as OfflineAudioContext,
            undefined,
            undefined,
            target
        );
        expect(() => invalidNode.applyOfflineNeuralPatch?.({ neuralModelMode: 'invalid-mode' })).toThrow(
            /unsupported schema/i
        );
        invalidNode.destroy();
        expect(() => invalidNode.applyOfflineNeuralPatch?.({ neuralModelMode: 'builtin' })).toThrow(
            /GrinderNode destroyed before offline neural patch applied/i
        );

        const { createReadyHandshake } = await import('#/infra/audioWorklet/workletInitShared');
        const setupDeferred = Promise.withResolvers<Record<string, unknown>>();
        vi.mocked(createReadyHandshake)
            .mockReturnValueOnce({
                promise: Promise.resolve({}),
                onMessage: () => 'other' as const,
                reject: () => 'late' as const,
                isSettled: () => true,
            })
            .mockReturnValueOnce({
                promise: setupDeferred.promise,
                onMessage: () => 'other' as const,
                reject: (err: Error) => {
                    setupDeferred.reject(err);
                    return 'error' as const;
                },
                isSettled: () => false,
            });
        const setupNode = await createGrinderNode(
            new FakeOfflineAudioContext() as unknown as OfflineAudioContext,
            undefined,
            undefined,
            target
        );
        const setupPromise = setupNode.completeOfflineSetup?.();
        expect(() => setupNode.applyOfflineNeuralPatch?.({ neuralModelMode: 'builtin' })).toThrow(
            /offline neural patch must apply before setup completion/i
        );
        setupNode.destroy();
        await expect(setupPromise).rejects.toThrow(/destroyed during offline setup/i);

        const faultDeferred = Promise.withResolvers<Record<string, unknown>>();
        vi.mocked(createReadyHandshake).mockReturnValueOnce({
            promise: faultDeferred.promise,
            onMessage: () => 'other' as const,
            reject: (err: Error) => {
                faultDeferred.reject(err);
                return 'error' as const;
            },
            isSettled: () => false,
        });
        const faultNode = await createGrinderNode(
            new FakeOfflineAudioContext() as unknown as OfflineAudioContext,
            undefined,
            undefined,
            target
        );
        const readyRejection = faultNode.ready.catch((error: unknown) => error);
        faultNode.workletNode.onprocessorerror?.(new ErrorEvent('processorerror'));
        expect(() => faultNode.applyOfflineNeuralPatch?.({ neuralModelMode: 'builtin' })).toThrow(
            /GrinderNode offline processor failed/i
        );
        expect(await readyRejection).toBeInstanceOf(Error);

        const unboundNode = await createGrinderNode(new FakeOfflineAudioContext() as unknown as OfflineAudioContext);
        expect(() => unboundNode.applyOfflineNeuralPatch?.({ neuralModelMode: 'builtin' })).toThrow(
            /requires an open control target/i
        );
        unboundNode.destroy();
    });
    it('posts reset only while the worklet port is open', async () => {
        const node = await createGrinderNode(makeCtx());
        postMessage.mockClear();

        node.reset();

        expect(postMessage).toHaveBeenCalledWith({ type: 'reset' });

        node.destroy();
        postMessage.mockClear();
        node.reset();

        expect(postMessage).not.toHaveBeenCalled();
    });

    it('rejects a scheduled fallback control when telemetry capacity cannot acknowledge a latency change', async () => {
        const { telemetryAllocator } = await import('../telemetryAllocator');
        vi.mocked(telemetryAllocator.allocateSlot).mockReturnValue(null);
        const node = await createGrinderNode(makeCtx(), undefined, undefined, {
            trackId: 'track-1',
            deviceId: 'grinder-1',
            deviceType: 'grinder',
            parameterIds: ['cabIrSlot'],
        });
        expect(telemetryAllocator.allocateSlot).toHaveReturnedWith(null);
        postMessage.mockClear();

        node.setParam('cabIrSlot', 0.5, 48_000);

        expect(postMessage).not.toHaveBeenCalled();
    });

    it('should invoke the latency callback only for a latency-changed message with a numeric latency', async () => {
        const node = await createGrinderNode(makeCtx());
        const cb = vi.fn();
        node.onLatencyChanged(cb);

        node.workletNode.port.onmessage?.({ data: { type: 'other-thing' } } as MessageEvent);
        expect(cb).not.toHaveBeenCalled();

        node.workletNode.port.onmessage?.({ data: { type: 'latency-changed', latency: 42 } } as MessageEvent);
        expect(cb).toHaveBeenCalledWith(42);
    });

    it('should log a runtime fault for a late error event, defaulting the message when absent, and ignore other late events', async () => {
        const { createReadyHandshake } = await import('#/infra/audioWorklet/workletInitShared');
        vi.spyOn(logger, 'warn').mockImplementation(() => {});
        vi.mocked(createReadyHandshake).mockReturnValueOnce({
            promise: Promise.resolve({}),
            onMessage: () => 'late' as const,
            reject: () => 'late' as const,
            isSettled: () => true,
        });

        const onRuntimeFailure = vi.fn();
        const node = await createGrinderNode(makeCtx(), undefined, undefined, undefined, onRuntimeFailure);

        node.workletNode.port.onmessage?.({ data: { type: 'ping' } } as MessageEvent);
        expect(logger.warn).not.toHaveBeenCalled();
        expect(onRuntimeFailure).not.toHaveBeenCalled();

        node.workletNode.port.onmessage?.({ data: { type: 'error' } } as MessageEvent);
        expect(logger.warn).toHaveBeenCalledWith(
            'GrinderNode runtime fault (WASM panic — processor faulted):',
            'Unknown error'
        );
        expect(onRuntimeFailure).toHaveBeenCalledWith('Unknown error');

        node.workletNode.port.onmessage?.({ data: { type: 'error', message: 'panic' } } as MessageEvent);
        expect(logger.warn).toHaveBeenCalledWith(
            'GrinderNode runtime fault (WASM panic — processor faulted):',
            'panic'
        );
        expect(onRuntimeFailure).toHaveBeenCalledWith('panic');
    });

    it('should schedule a meter poll only once a telemetry slot is available, defaulting missing fields to 0', async () => {
        const { telemetryAllocator, GRINDER_IDX } = await import('../telemetryAllocator');
        const raf = vi.fn();
        vi.stubGlobal('requestAnimationFrame', raf);

        const noSlotNode = await createGrinderNode(makeCtx());
        noSlotNode.onMeterData(vi.fn());
        expect(raf).not.toHaveBeenCalled();

        const view = new Float32Array(6); // shorter than a full slot: exercises the ?? 0 fallback
        view[GRINDER_IDX.inputDb] = -12;
        view[GRINDER_IDX.preampDb] = 3;
        view[GRINDER_IDX.powerAmpDb] = 1.5;
        view[GRINDER_IDX.outputDb] = -2;
        view[GRINDER_IDX.gateOpen] = 1;
        vi.mocked(telemetryAllocator.allocateSlot).mockReturnValue({
            sab: {} as SharedArrayBuffer,
            byteOffset: 0,
            view,
            // Full-length seqlock view: the counter lives at the last slot index
            // (31), so the reader needs the whole slot even when the float view
            // under test is deliberately short.
            seqView: new Int32Array(32),
        });
        const rafCallbacks: FrameRequestCallback[] = [];
        vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
            rafCallbacks.push(cb);
            return rafCallbacks.length;
        });
        vi.stubGlobal('cancelAnimationFrame', vi.fn());

        const node = await createGrinderNode(makeCtx());
        const cb = vi.fn();
        node.onMeterData(cb);
        rafCallbacks[0]!(0);

        expect(cb).toHaveBeenCalledWith({
            inputDb: -12,
            preampDb: 3,
            powerAmpDb: 1.5,
            outputDb: -2,
            gateOpen: 1,
            gateEnvelopeDb: 0,
            sagVoltage: 0,
            latency: 0,
            neuralCpuPercent: 0,
            neuralWarmupProgress: 0,
        });
    });

    it('refreshes latency from the telemetry signal outside the worklet render callback', async () => {
        const { telemetryAllocator, GRINDER_IDX } = await import('../telemetryAllocator');
        const view = new Float32Array(32);
        view[GRINDER_IDX.latency] = 96;
        vi.mocked(telemetryAllocator.allocateSlot).mockReturnValue({
            sab: {} as SharedArrayBuffer,
            byteOffset: 0,
            view,
            seqView: new Int32Array(32),
        });
        const rafCallbacks: FrameRequestCallback[] = [];
        vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
            rafCallbacks.push(cb);
            return rafCallbacks.length;
        });

        const node = await createGrinderNode(makeCtx());
        const latencyCallback = vi.fn();
        node.onLatencyChanged(latencyCallback);
        node.onMeterData(vi.fn());
        rafCallbacks[0]!(0);

        expect(latencyCallback).toHaveBeenCalledWith(96);
    });

    it('should connect to the destination and swallow a disconnect error instead of throwing', async () => {
        disconnect.mockImplementation(() => {
            throw new Error('already disconnected');
        });
        const node = await createGrinderNode(makeCtx());
        const dest = {} as AudioNode;

        node.connect(dest);
        expect(connect).toHaveBeenCalledWith(dest);
        expect(() => node.disconnect()).not.toThrow();
    });

    it('should release the telemetry slot, cancel the meter poll and pending param flush, disconnect and close the port on destroy', async () => {
        const { telemetryAllocator } = await import('../telemetryAllocator');
        vi.mocked(telemetryAllocator.allocateSlot).mockReturnValue({
            sab: {} as SharedArrayBuffer,
            byteOffset: 96,
            view: new Float32Array(32),
            seqView: new Int32Array(32),
        });
        let nextId = 10;
        vi.stubGlobal('requestAnimationFrame', () => nextId++);
        const cancelRaf = vi.fn();
        vi.stubGlobal('cancelAnimationFrame', cancelRaf);

        const node = await createGrinderNode(makeCtx(), undefined, undefined, {
            trackId: 'track-1',
            deviceId: 'grinder-1',
            deviceType: 'grinder',
            parameterIds: ['cabIrSlot'],
        });
        node.onMeterData(vi.fn()); // schedules a meter poll (meterRafId = 10)
        node.onMeterData(vi.fn()); // cancels 10, reschedules (meterRafId = 11)
        node.setParam('cabIrSlot', 0.5); // queues a param flush (paramFlushRafId = 12)

        node.destroy();

        expect(cancelRaf).toHaveBeenCalledWith(10);
        expect(cancelRaf).toHaveBeenCalledWith(11);
        expect(cancelRaf).toHaveBeenCalledWith(12);
        expect(telemetryAllocator.releaseSlot).toHaveBeenCalledWith(96);
        expect(disconnect).toHaveBeenCalled();
        expect(close).toHaveBeenCalled();
    });

    it('destroy is a safe no-op when no slot, poll, or param flush is active', async () => {
        // Default allocateSlot returns null; onMeterData and setParam never
        // called → all three destroy guards take their false arms.
        const cancelRaf = vi.fn();
        vi.stubGlobal('cancelAnimationFrame', cancelRaf);

        const node = await createGrinderNode(makeCtx());
        node.destroy();

        expect(cancelRaf).not.toHaveBeenCalled();
        expect(disconnect).toHaveBeenCalled();
        expect(close).toHaveBeenCalled();
    });

    it('should post message-port params immediately when requestAnimationFrame is unavailable', async () => {
        vi.stubGlobal('requestAnimationFrame', undefined);

        const node = await createGrinderNode(makeCtx(), undefined, undefined, {
            trackId: 'track-1',
            deviceId: 'grinder-1',
            deviceType: 'grinder',
            parameterIds: ['cabIrSlot'],
        });
        postMessage.mockClear();

        node.setParam('cabIrSlot', 0.42);

        expect(postMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                schemaVersion: 1,
                command: 'set-fallback-param',
                target: {
                    trackId: 'track-1',
                    deviceId: 'grinder-1',
                    deviceType: 'grinder',
                    parameterId: 'cabIrSlot',
                },
                value: 0.42,
                scheduling: { targetFrame: null, deadlineFrame: null },
            })
        );
    });

    it('should expose the underlying worklet node and a ready promise', async () => {
        const node = await createGrinderNode(makeCtx());

        expect(node.workletNode).toBeDefined();
        await expect(node.ready).resolves.toEqual({});
    });
});

// ── Fix 9: message-port params coalesce per animation frame ──
//
// A param with no backing AudioParam is forwarded to the worklet via
// postMessage. A rapid live knob drag fires setParam many times per frame;
// without coalescing each call is its own structured-clone post, flooding the
// port. The node buffers the latest immediate value per name and flushes once
// per requestAnimationFrame; scheduled automation keeps every point.
describe('GrinderNode setParam coalescing', () => {
    let rafCallbacks: FrameRequestCallback[];
    let postMessage: ReturnType<typeof vi.fn>;
    let parameters: Map<string, unknown>;

    beforeEach(() => {
        rafCallbacks = [];
        postMessage = vi.fn();
        // Empty parameters map → every setParam takes the postMessage path.
        parameters = new Map();

        class FakeWorkletNode {
            port = { postMessage, onmessage: null, close: vi.fn() };
            parameters = parameters;
            connect = vi.fn();
            disconnect = vi.fn();
        }
        vi.stubGlobal('AudioWorkletNode', FakeWorkletNode);
        vi.stubGlobal(
            'SharedArrayBuffer',
            class extends ArrayBuffer {
                constructor(length: number) {
                    super(length);
                }
            }
        );
        // Capture rAF callbacks so the test controls when a frame flushes.
        vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
            rafCallbacks.push(cb);
            return rafCallbacks.length;
        });
        vi.stubGlobal('cancelAnimationFrame', vi.fn());
        // Grinder fetches its WASM via its own fetcher; return a valid response.
        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValue({ ok: true, status: 200, arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)) })
        );
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.clearAllMocks();
    });

    function flushFrame(): void {
        const cbs = rafCallbacks.splice(0);
        for (const cb of cbs) {
            cb(performance.now());
        }
    }

    async function makeNode() {
        const ctx = Object.assign(new EventTarget(), {
            currentTime: 0,
            state: 'running',
        }) as unknown as BaseAudioContext;
        return createGrinderNode(ctx, undefined, undefined, {
            trackId: 'track-1',
            deviceId: 'grinder-1',
            deviceType: 'grinder',
            parameterIds: ['preOverdriveDrive', 'preOverdriveTone'],
        });
    }

    it('collapses repeated posts of one param into a single post per frame', async () => {
        const node = await makeNode();
        postMessage.mockClear(); // ignore the init post

        // A rapid sweep: many setParam calls within one frame.
        node.setParam('preOverdriveDrive', 0.1);
        node.setParam('preOverdriveDrive', 0.4);
        node.setParam('preOverdriveDrive', 0.9);

        // Nothing posted yet — buffered until the frame flush.
        const paramPostsBeforeFrame = postMessage.mock.calls.filter(
            (c) => (c[0] as { command?: string })?.command === 'set-fallback-param'
        );
        expect(paramPostsBeforeFrame.length).toBe(0);

        flushFrame();

        // Exactly one post, carrying the LAST value of the sweep.
        const paramPosts = postMessage.mock.calls.filter(
            (c) => (c[0] as { command?: string })?.command === 'set-fallback-param'
        );
        expect(paramPosts.length).toBe(1);
        expect(paramPosts[0]![0]).toEqual(
            expect.objectContaining({
                schemaVersion: 1,
                command: 'set-fallback-param',
                target: {
                    trackId: 'track-1',
                    deviceId: 'grinder-1',
                    deviceType: 'grinder',
                    parameterId: 'preOverdriveDrive',
                },
                value: 0.9,
                scheduling: { targetFrame: null, deadlineFrame: null },
            })
        );
    });

    it('preserves ordered scheduled controls for one parameter before a frame flush', async () => {
        const { telemetryAllocator } = await import('../telemetryAllocator');
        vi.mocked(telemetryAllocator.allocateSlot).mockReturnValue({
            sab: {} as SharedArrayBuffer,
            byteOffset: 0,
            view: new Float32Array(32),
            seqView: new Int32Array(32),
        });
        const node = await makeNode();
        postMessage.mockClear();

        node.setParam('preOverdriveDrive', 0.2, 1_024);
        node.setParam('preOverdriveDrive', 0.8, 2_048);
        node.setParam('ampModel', 4, 3_072); // Known but not captured: scheduled admission remains closed.

        const scheduledPostsBeforeFrame = postMessage.mock.calls.filter(
            (call) => (call[0] as { command?: string }).command === 'set-fallback-param'
        );
        expect(scheduledPostsBeforeFrame).toHaveLength(2);
        flushFrame();

        const scheduledPosts = postMessage.mock.calls
            .map((call) => call[0])
            .filter(
                (
                    message
                ): message is {
                    command: 'set-fallback-param';
                    value: number;
                    correlation: { controlSequence: number };
                    scheduling: { targetFrame: number; deadlineFrame: number };
                } => (message as { command?: string }).command === 'set-fallback-param'
            );
        expect(scheduledPosts).toEqual([
            expect.objectContaining({
                value: 0.2,
                correlation: expect.objectContaining({ controlSequence: 1 }),
                scheduling: { targetFrame: 1_024, deadlineFrame: 1_152 },
            }),
            expect.objectContaining({
                value: 0.8,
                correlation: expect.objectContaining({ controlSequence: 2 }),
                scheduling: { targetFrame: 2_048, deadlineFrame: 2_176 },
            }),
        ]);
    });

    it('posts the latest value per distinct param name in one frame', async () => {
        const node = await makeNode();
        postMessage.mockClear();

        node.setParam('preOverdriveDrive', 0.5);
        node.setParam('preOverdriveTone', 0.2);
        node.setParam('preOverdriveDrive', 0.7);

        flushFrame();

        const paramPosts = postMessage.mock.calls
            .filter((c) => (c[0] as { command?: string })?.command === 'set-fallback-param')
            .map((c) => c[0]);
        expect(paramPosts).toContainEqual(
            expect.objectContaining({
                target: expect.objectContaining({ parameterId: 'preOverdriveDrive' }),
                value: 0.7,
            })
        );
        expect(paramPosts).toContainEqual(
            expect.objectContaining({
                target: expect.objectContaining({ parameterId: 'preOverdriveTone' }),
                value: 0.2,
            })
        );
        expect(paramPosts.length).toBe(2);
    });

    it('flushes coalesced live params strictly before posting apply-grinder-neural-patch so rAF cannot clobber the model', async () => {
        const ctx = Object.assign(new EventTarget(), {
            currentTime: 0,
            state: 'running',
        }) as unknown as BaseAudioContext;
        const node = await createGrinderNode(ctx, undefined, undefined, {
            trackId: 'track-1',
            deviceId: 'grinder-1',
            deviceType: 'grinder',
            parameterIds: ['neuralModelSlot', 'preOverdriveDrive'],
        });
        postMessage.mockClear();

        node.setParam('neuralModelSlot', 1);
        expect(postMessage).not.toHaveBeenCalled();
        expect(rafCallbacks).toHaveLength(1);

        node.setPatch({
            neuralModelMode: 'imported',
            profile: {
                preferredTier: 'standard',
                inputDrive: 1,
                asymmetry: 0,
                outputTrim: 0,
                contourMix: 0.5,
                recurrentBias: 0,
                convWeights: [],
            },
            modelJson: '{"architecture":"Linear","weights":[0.5]}',
        });

        const commandsBeforeRaf = postMessage.mock.calls.map(
            (call) =>
                call[0] as {
                    command?: string;
                    target?: { parameterId?: string };
                    value?: number;
                    correlation?: { controlSequence?: number };
                }
        );
        expect(commandsBeforeRaf).toHaveLength(2);
        expect(commandsBeforeRaf[0]).toEqual(
            expect.objectContaining({
                command: 'set-fallback-param',
                target: expect.objectContaining({ parameterId: 'neuralModelSlot' }),
                value: 1,
                correlation: expect.objectContaining({ controlSequence: 1 }),
            })
        );
        expect(commandsBeforeRaf[1]).toEqual(
            expect.objectContaining({
                command: 'apply-grinder-neural-patch',
                correlation: expect.objectContaining({ controlSequence: 2 }),
            })
        );
        expect(globalThis.cancelAnimationFrame).toHaveBeenCalledWith(1);

        // Even if the stale rAF fires, pendingParamPosts was already drained and must not post again.
        postMessage.mockClear();
        flushFrame();
        expect(postMessage).not.toHaveBeenCalled();
    });

    it('delivers neuralModelSlot via atomic builtin neural patch even when initial controlTarget omitted neuralModelSlot', async () => {
        const ctx = Object.assign(new EventTarget(), {
            currentTime: 0,
            state: 'running',
        }) as unknown as BaseAudioContext;
        // Reloaded imported-NAM projects omit neuralModelSlot from parameterIds; setParam drops it,
        // while setPatch carries it atomically through apply-grinder-neural-patch.
        const node = await createGrinderNode(ctx, undefined, undefined, {
            trackId: 'track-1',
            deviceId: 'grinder-1',
            deviceType: 'grinder',
            parameterIds: ['preOverdriveDrive'],
        });
        postMessage.mockClear();

        node.setParam('neuralModelSlot', 2);
        flushFrame();
        expect(postMessage).not.toHaveBeenCalled();

        node.setPatch({ neuralModelMode: 'builtin', neuralModelSlot: 2 });

        expect(postMessage).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                command: 'apply-grinder-neural-patch',
                patch: { neuralModelMode: 'builtin', neuralModelSlot: 2 },
            })
        );
    });
});
