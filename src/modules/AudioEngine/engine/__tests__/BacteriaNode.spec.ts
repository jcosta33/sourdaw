import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { createBacteriaNode, extractBacteriaModAssignments, isBacteriaDevice } from '../BacteriaNode';

import type { RuntimeDeviceControl, RuntimeDeviceControlInitialization } from '../../models/RuntimeDeviceControl';

// Mock the worklet-init helpers so createBacteriaNode resolves without a real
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
        isSettled: () => true,
    })),
}));

// SAB requirement is satisfied in the test environment; make it a no-op so the
// factory does not throw before reaching setParam.
vi.mock('../pluginHostingErrors', () => ({ requireSharedArrayBuffer: vi.fn() }));

// No telemetry slot by default; individual tests override allocateSlot to
// exercise the slot-present branches (init-sab post, meter polling).
vi.mock('../telemetryAllocator', async () => {
    const actual = await vi.importActual<typeof import('../telemetryAllocator')>('../telemetryAllocator');
    return { ...actual, telemetryAllocator: { allocateSlot: vi.fn(() => null), releaseSlot: vi.fn() } };
});

vi.mock('../../worklets/bacteriaProcessor.ts?worker&url', () => ({ default: 'bacteria-processor-url' }));

describe('isBacteriaDevice', () => {
    it('should return true only for the bacteria device type string', () => {
        expect(isBacteriaDevice('bacteria')).toBe(true);
        expect(isBacteriaDevice('gluten')).toBe(false);
    });
});

describe('createBacteriaNode', () => {
    let postMessage: ReturnType<typeof vi.fn>;
    let disconnect: ReturnType<typeof vi.fn>;
    let connect: ReturnType<typeof vi.fn>;
    let close: ReturnType<typeof vi.fn>;
    let resume: ReturnType<typeof vi.fn>;
    let workletOptions: AudioWorkletNodeOptions[];

    beforeEach(async () => {
        postMessage = vi.fn();
        disconnect = vi.fn();
        connect = vi.fn();
        close = vi.fn();
        resume = vi.fn().mockResolvedValue(undefined);
        workletOptions = [];

        class FakeWorkletNode {
            constructor(_ctx: BaseAudioContext, _name: string, options: AudioWorkletNodeOptions) {
                workletOptions.push(options);
            }
            port = { postMessage, onmessage: null as ((e: MessageEvent) => void) | null, close };
            connect = connect;
            disconnect = disconnect;
        }
        vi.stubGlobal('AudioWorkletNode', FakeWorkletNode);

        const { telemetryAllocator } = await import('../telemetryAllocator');
        vi.mocked(telemetryAllocator.allocateSlot).mockReturnValue(null);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.clearAllMocks();
    });

    function makeCtx(state: 'running' | 'suspended' = 'running') {
        class FakeAudioContext {
            state = state;
            resume = resume;
        }
        vi.stubGlobal('AudioContext', FakeAudioContext);
        return new FakeAudioContext() as unknown as BaseAudioContext;
    }
    const target = { trackId: 'track-1', deviceId: 'bacteria-1', deviceType: 'bacteria', parameterIds: ['drive'] };

    it('selects corrected construction only from a marked Bacteria target', async () => {
        await createBacteriaNode(makeCtx(), undefined, undefined, {
            ...target,
            parameterIds: ['mix', 'linearCrossoverRevision'],
        });
        await createBacteriaNode(makeCtx(), undefined, undefined, target);
        await createBacteriaNode(makeCtx());
        expect(workletOptions.map((options) => options.processorOptions.correctedLinearCrossover)).toEqual([
            true,
            false,
            false,
        ]);
    });

    it('should resume the context only when it starts out suspended', async () => {
        await createBacteriaNode(makeCtx('suspended'));
        expect(resume).toHaveBeenCalledTimes(1);

        resume.mockClear();
        await createBacteriaNode(makeCtx('running'));
        expect(resume).not.toHaveBeenCalled();
    });

    it('should guard on SharedArrayBuffer availability and post init-sab only when a slot was allocated', async () => {
        const { requireSharedArrayBuffer } = await import('../pluginHostingErrors');
        const { telemetryAllocator } = await import('../telemetryAllocator');

        await createBacteriaNode(makeCtx());
        expect(requireSharedArrayBuffer).toHaveBeenCalledWith('Bacteria');
        expect(postMessage.mock.calls.some((c) => (c[0] as { type?: string }).type === 'init-sab')).toBe(false);

        vi.mocked(telemetryAllocator.allocateSlot).mockReturnValueOnce({
            sab: {} as SharedArrayBuffer,
            byteOffset: 128,
            view: new Float32Array(32),
            seqView: new Int32Array(32),
        });
        postMessage.mockClear();

        await createBacteriaNode(makeCtx());

        expect(postMessage).toHaveBeenCalledWith({ type: 'init-sab', sab: expect.anything(), byteOffset: 128 });
    });

    it('should forward a finite setParam value and drop a non-finite one', async () => {
        const node = await createBacteriaNode(makeCtx(), undefined, undefined, target);
        postMessage.mockClear();

        node.setParam('drive', 0.6);
        node.setParam('drive', Number.NaN);

        expect(postMessage).toHaveBeenCalledTimes(1);
        expect(postMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                command: 'set-fallback-param',
                target: expect.objectContaining({ parameterId: 'drive' }),
                value: 0.6,
            })
        );
    });

    it('admits Bacteria bridge band keys, rejects synthetic keys, and refuses scheduled control without telemetry', async () => {
        const node = await createBacteriaNode(makeCtx(), undefined, undefined, target);
        postMessage.mockClear();

        node.setParam('band5_drive', 0.6);
        node.setParam('synthetic-control', 1);
        node.setParam('drive', 0.6, 48_000);

        expect(postMessage).toHaveBeenCalledTimes(1);
        expect(postMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                command: 'set-fallback-param',
                target: expect.objectContaining({ parameterId: 'band5_drive' }),
                scheduling: { targetFrame: null, deadlineFrame: null },
            })
        );
    });

    it('sends scheduled control only with a telemetry slot and retains the requested frame/deadline', async () => {
        const { telemetryAllocator } = await import('../telemetryAllocator');
        vi.mocked(telemetryAllocator.allocateSlot).mockReturnValue({
            sab: {} as SharedArrayBuffer,
            byteOffset: 0,
            view: new Float32Array(32),
            seqView: new Int32Array(32),
        });
        const node = await createBacteriaNode(makeCtx(), undefined, undefined, target);
        postMessage.mockClear();

        node.setParam('drive', 0.6, 48_000);

        expect(postMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                scheduling: { targetFrame: 48_000, deadlineFrame: 48_128 },
            })
        );
    });

    it('forwards every band Body choice through its immutable production target without widening admission', async () => {
        const callerTarget = { ...target, parameterIds: ['synthetic-control', 'band6_convolutionIr'] };
        const node = await createBacteriaNode(makeCtx(), undefined, undefined, callerTarget);
        const initialization = postMessage.mock.calls.find(
            ([message]) => message.command === 'initialize-fallback-control'
        )?.[0] as RuntimeDeviceControlInitialization;
        expect(initialization).toBeDefined();
        expect(Object.isFrozen(initialization)).toBe(true);
        expect(Object.isFrozen(initialization.target)).toBe(true);
        expect(Object.isFrozen(initialization.target.parameterIds)).toBe(true);
        expect(Object.isFrozen(initialization.correlation)).toBe(true);
        expect(initialization.correlation.workletGeneration).toBeGreaterThan(0);
        expect(initialization.target.parameterIds).not.toContain('synthetic-control');
        expect(initialization.target.parameterIds).not.toContain('band6_convolutionIr');

        callerTarget.trackId = 'changed-track';
        callerTarget.deviceId = 'changed-device';
        callerTarget.deviceType = 'changed-type';
        postMessage.mockClear();

        // The Body protocol is None=-1, Ceramic=0, Wood=1, Metal=2, Spring=3.
        const choices = [-1, 0, 1, 2, 3];
        let controlSequence = 0;
        for (let band = 0; band < 6; band++) {
            const parameterId = `band${band}_convolutionIr`;
            expect(initialization.target.parameterIds).toContain(parameterId);
            for (const value of choices) {
                node.setParam(parameterId, value);
                controlSequence++;
                const control = postMessage.mock.lastCall?.[0] as RuntimeDeviceControl;
                expect(control).toEqual({
                    schemaVersion: 1,
                    command: 'set-fallback-param',
                    target: {
                        trackId: target.trackId,
                        deviceId: target.deviceId,
                        deviceType: target.deviceType,
                        parameterId,
                    },
                    value,
                    correlation: {
                        workletGeneration: initialization.correlation.workletGeneration,
                        controlSequence,
                    },
                    scheduling: { targetFrame: null, deadlineFrame: null },
                });
                expect(Object.isFrozen(control)).toBe(true);
                expect(Object.isFrozen(control.target)).toBe(true);
                expect(Object.isFrozen(control.correlation)).toBe(true);
                expect(Object.isFrozen(control.scheduling)).toBe(true);
            }
        }

        node.setParam('synthetic-control', 3);
        node.setParam('band6_convolutionIr', 3);
        node.setParam('band5_convolutionIr', Number.NaN);
        node.setParam('band5_convolutionIr', 3, 48_000);
        expect(postMessage).toHaveBeenCalledTimes(controlSequence);
    });

    // The worklet's assignment-table contract: one replacement message carrying
    // the numeric table, and silence after destroy.
    it('posts the whole assignment table as one set-mod-assignments message', async () => {
        const node = await createBacteriaNode(makeCtx());
        postMessage.mockClear();

        node.setModAssignments([
            { sourceId: 0, targetParam: 16, amount: 50 },
            { sourceId: 6, targetParam: 17, amount: -300 },
        ]);

        expect(postMessage).toHaveBeenCalledTimes(1);
        expect(postMessage).toHaveBeenCalledWith({
            type: 'set-mod-assignments',
            assignments: [
                { sourceId: 0, targetParam: 16, amount: 50 },
                { sourceId: 6, targetParam: 17, amount: -300 },
            ],
        });
    });

    it('stays silent about assignments after destroy', async () => {
        const node = await createBacteriaNode(makeCtx());
        node.destroy();
        postMessage.mockClear();

        node.setModAssignments([{ sourceId: 0, targetParam: 16, amount: 50 }]);

        expect(postMessage).not.toHaveBeenCalled();
    });

    it('should forward setBypass as a param message named bypass', async () => {
        const node = await createBacteriaNode(makeCtx(), undefined, undefined, target);
        postMessage.mockClear();

        node.setBypass(true);
        expect(postMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                command: 'set-fallback-param',
                target: expect.objectContaining({ parameterId: 'bypass' }),
                value: 1,
            })
        );

        node.setBypass(false);
        expect(postMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                command: 'set-fallback-param',
                target: expect.objectContaining({ parameterId: 'bypass' }),
                value: 0,
            })
        );
    });

    // Mirrors GrinderNode's reset pin: the reset reaches the worklet as a bare
    // `{ type: 'reset' }` message, and a destroyed node stays silent.
    it('posts reset only while the worklet port is open', async () => {
        const node = await createBacteriaNode(makeCtx());
        postMessage.mockClear();

        node.reset();

        expect(postMessage).toHaveBeenCalledWith({ type: 'reset' });

        node.destroy();
        postMessage.mockClear();
        node.reset();

        expect(postMessage).not.toHaveBeenCalled();
    });

    it('should poll meter data only when a telemetry slot is available, converting band levels to dB', async () => {
        const { telemetryAllocator, BACTERIA_IDX, TELEMETRY_SEQ_IDX } = await import('../telemetryAllocator');
        const raf = vi.fn();
        vi.stubGlobal('requestAnimationFrame', raf);

        const noSlotNode = await createBacteriaNode(makeCtx());
        noSlotNode.onMeterData(vi.fn());
        expect(raf).not.toHaveBeenCalled();

        const view = new Float32Array(32);
        view[BACTERIA_IDX.inputDb] = -6;
        view[BACTERIA_IDX.outputDb] = -3;
        view[BACTERIA_IDX.latency] = 128;
        view[BACTERIA_IDX.bandLevelsBase] = 1; // linear 1.0 → 0 dB
        const seqView = new Int32Array(32);
        seqView[TELEMETRY_SEQ_IDX] = 2; // one settled publish
        vi.mocked(telemetryAllocator.allocateSlot).mockReturnValue({
            sab: {} as SharedArrayBuffer,
            byteOffset: 0,
            view,
            seqView,
        });
        const rafCallbacks: FrameRequestCallback[] = [];
        vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
            rafCallbacks.push(cb);
            return rafCallbacks.length;
        });
        vi.stubGlobal('cancelAnimationFrame', vi.fn());

        const node = await createBacteriaNode(makeCtx());
        const cb = vi.fn();
        node.onMeterData(cb);
        rafCallbacks[0]!(0);

        expect(cb).toHaveBeenCalledTimes(1);
        const data = cb.mock.calls[0]![0] as {
            inputDb: number;
            outputDb: number;
            latency: number;
            bandLevels: number[];
        };
        expect(data).toEqual({
            inputDb: -6,
            outputDb: -3,
            latency: 128,
            bandLevels: [0, -100, -100, -100, -100, -100],
        });
    });

    it('reports no meter or latency from a slot nothing has published to, then the silent reading', async () => {
        const { telemetryAllocator, TELEMETRY_SEQ_IDX } = await import('../telemetryAllocator');
        const view = new Float32Array(32);
        const seqView = new Int32Array(32);
        vi.mocked(telemetryAllocator.allocateSlot).mockReturnValue({
            sab: {} as SharedArrayBuffer,
            byteOffset: 0,
            view,
            seqView,
        });
        const rafCallbacks: FrameRequestCallback[] = [];
        vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
            rafCallbacks.push(cb);
            return rafCallbacks.length;
        });
        vi.stubGlobal('cancelAnimationFrame', vi.fn());

        const node = await createBacteriaNode(makeCtx());
        const meters = vi.fn();
        const latency = vi.fn();
        node.onLatencyChanged(latency);
        node.onMeterData(meters);
        rafCallbacks[0]!(0);

        expect(meters).not.toHaveBeenCalled();
        expect(latency).not.toHaveBeenCalled();

        view.fill(-100, 0, 2);
        seqView[TELEMETRY_SEQ_IDX] = 2;
        rafCallbacks[1]!(0);

        expect(meters).toHaveBeenCalledWith({
            inputDb: -100,
            outputDb: -100,
            latency: 0,
            bandLevels: [-100, -100, -100, -100, -100, -100],
        });
    });

    it('should invoke the latency callback when the worklet posts a latency-changed message', async () => {
        const node = await createBacteriaNode(makeCtx());
        const cb = vi.fn();
        node.onLatencyChanged(cb);

        node.workletNode.port.onmessage?.({ data: { type: 'latency-changed', latency: 42 } } as MessageEvent);

        expect(cb).toHaveBeenCalledWith(42);
    });

    it('should connect to the destination and swallow a disconnect error instead of throwing', async () => {
        disconnect.mockImplementation(() => {
            throw new Error('already disconnected');
        });
        const node = await createBacteriaNode(makeCtx());
        const dest = {} as AudioNode;

        node.connect(dest);
        expect(connect).toHaveBeenCalledWith(dest);
        expect(() => node.disconnect()).not.toThrow();
    });

    it('should release the telemetry slot, cancel polling, disconnect and close the port on destroy', async () => {
        const { telemetryAllocator } = await import('../telemetryAllocator');
        vi.mocked(telemetryAllocator.allocateSlot).mockReturnValue({
            sab: {} as SharedArrayBuffer,
            byteOffset: 64,
            view: new Float32Array(32),
            seqView: new Int32Array(32),
        });
        vi.stubGlobal('requestAnimationFrame', () => 7);
        const cancelRaf = vi.fn();
        vi.stubGlobal('cancelAnimationFrame', cancelRaf);

        const node = await createBacteriaNode(makeCtx());
        node.onMeterData(vi.fn());

        node.destroy();
        postMessage.mockClear();
        node.setParam('band5_drive', 0.4);
        node.setBypass(true);
        node.destroy();

        expect(postMessage).not.toHaveBeenCalled();
        expect(telemetryAllocator.releaseSlot).toHaveBeenCalledWith(64);
        expect(cancelRaf).toHaveBeenCalledWith(7);
        expect(disconnect).toHaveBeenCalled();
        expect(close).toHaveBeenCalled();
    });

    it('should expose the underlying worklet node and a ready promise', async () => {
        const node = await createBacteriaNode(makeCtx());

        expect(node.workletNode).toBeDefined();
        await expect(node.ready).resolves.toEqual({});
    });

    it('cancels a prior meter rAF before installing a new polling loop', async () => {
        const { telemetryAllocator } = await import('../telemetryAllocator');
        vi.mocked(telemetryAllocator.allocateSlot).mockReturnValue({
            sab: {} as SharedArrayBuffer,
            byteOffset: 0,
            view: new Float32Array(32),
            seqView: new Int32Array(32),
        });
        const rafCallbacks: FrameRequestCallback[] = [];
        vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
            rafCallbacks.push(cb);
            return rafCallbacks.length;
        });
        const cancelRaf = vi.fn();
        vi.stubGlobal('cancelAnimationFrame', cancelRaf);

        const node = await createBacteriaNode(makeCtx());
        node.onMeterData(vi.fn());
        // A second registration cancels the first scheduled frame (the
        // `meterRafId !== null` guard) before starting a fresh loop.
        node.onMeterData(vi.fn());

        expect(cancelRaf).toHaveBeenCalledWith(1);
    });

    it('destroy is a safe no-op when no slot was allocated and no poll is running', async () => {
        const cancelRaf = vi.fn();
        vi.stubGlobal('cancelAnimationFrame', cancelRaf);

        const node = await createBacteriaNode(makeCtx());
        node.destroy();

        expect(cancelRaf).not.toHaveBeenCalled();
        expect(disconnect).toHaveBeenCalled();
        expect(close).toHaveBeenCalled();
    });

    it('skips the latency handler when the handshake classifies the message as ready/late', async () => {
        const { createReadyHandshake } = await import('#/infra/audioWorklet/workletInitShared');
        vi.mocked(createReadyHandshake).mockReturnValueOnce({
            promise: Promise.resolve({}),
            onMessage: () => 'ready' as const,
            reject: () => 'late' as const,
            isSettled: () => true,
        });

        const node = await createBacteriaNode(makeCtx());
        const cb = vi.fn();
        node.onLatencyChanged(cb);

        node.workletNode.port.onmessage?.({ data: { type: 'latency-changed', latency: 9 } } as MessageEvent);
        // outcome was 'ready', not 'other' → latency handler skipped.
        expect(cb).not.toHaveBeenCalled();
    });
});

describe('extractBacteriaModAssignments', () => {
    it('reads a well-formed table and passes it through untouched', () => {
        const table = [
            { sourceId: 0, targetParam: 16, amount: 50 },
            { sourceId: 6, targetParam: 0, amount: -1 },
        ];
        expect(extractBacteriaModAssignments({ modAssignments: table })).toEqual(table);
    });

    it('returns null for records without an assignments table', () => {
        expect(extractBacteriaModAssignments({ mix: 0.5 })).toBeNull();
        expect(extractBacteriaModAssignments({ modAssignments: 'all rows' })).toBeNull();
    });

    it('returns null when any row is not a numeric triple (all-or-nothing)', () => {
        expect(
            extractBacteriaModAssignments({
                modAssignments: [{ sourceId: 0, targetParam: 16, amount: Number.NaN }],
            })
        ).toBeNull();
        expect(
            extractBacteriaModAssignments({
                modAssignments: [{ sourceId: 'lfo1', targetParam: 16, amount: 1 }],
            })
        ).toBeNull();
        expect(extractBacteriaModAssignments({ modAssignments: [null] })).toBeNull();
    });

    it('accepts an empty table as a valid replacement', () => {
        expect(extractBacteriaModAssignments({ modAssignments: [] })).toEqual([]);
    });
});
