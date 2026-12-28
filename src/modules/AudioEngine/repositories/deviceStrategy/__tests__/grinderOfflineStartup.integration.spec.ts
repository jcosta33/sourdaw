import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createGrinderNode } from '../../../engine/GrinderNode';
import { createOfflineGrinderSetupError } from '../../../errors/OfflineGrinderSetupError';
import {
    loadGrinderProcessorConstructor,
    grinderLoadModelCalls,
    grinderSetParamCalls,
    resetGrinderProcessorCalls,
    setGrinderLatencySamplesAfterLoadModel,
    setGrinderLatencySamplesAfterSetParam,
    setGrinderModelRejection,
    type GrinderProcessorLike,
} from '../../../testing/grinderProcessorTestHarness';
import { createNativeDspStrategy } from '../NativeDspDeviceStrategy';

vi.mock('#/infra/audioWorklet/workletInitShared', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/infra/audioWorklet/workletInitShared')>()),
    ensureWorkletRegistered: vi.fn().mockResolvedValue(undefined),
    fetchWasmModule: vi.fn().mockResolvedValue({
        module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
        commit: vi.fn(),
        release: vi.fn(),
    }),
}));

vi.mock('../../../engine/telemetryAllocator', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../engine/telemetryAllocator')>()),
    telemetryAllocator: { allocateSlot: vi.fn(() => null), releaseSlot: vi.fn() },
}));

class OfflineContext {
    currentTime = 0;
    sampleRate = 48_000;
}

const target = {
    trackId: 'offline-grinder-track',
    deviceId: 'grinder-1',
    deviceType: 'grinder',
    parameterIds: ['neuralCustomOutputTrim'],
};

describe('offline Grinder startup consumption', () => {
    let queued: unknown[];
    let postedKinds: string[];
    let processor: GrinderProcessorLike;
    let worklets: Array<{
        port: { onmessage: ((event: MessageEvent<unknown>) => void) | null; close: ReturnType<typeof vi.fn> };
        disconnect: ReturnType<typeof vi.fn>;
        onprocessorerror: (() => void) | null;
    }>;

    beforeEach(async () => {
        resetGrinderProcessorCalls();
        vi.stubGlobal('sampleRate', 48_000);
        vi.stubGlobal('currentFrame', 0);
        vi.stubGlobal('AudioContext', class {});
        vi.stubGlobal('OfflineAudioContext', OfflineContext);
        queued = [];
        postedKinds = [];
        worklets = [];
        const Processor = await loadGrinderProcessorConstructor();
        class WorkletNode {
            parameters = new Map<string, AudioParam>();
            disconnect = vi.fn();
            onprocessorerror: (() => void) | null = null;
            listeners = new Set<(event: MessageEvent<unknown>) => void>();
            port = {
                onmessage: null as ((event: MessageEvent<unknown>) => void) | null,
                close: vi.fn(),
                addEventListener: (_type: string, listener: (event: MessageEvent<unknown>) => void) =>
                    this.listeners.add(listener),
                removeEventListener: (_type: string, listener: (event: MessageEvent<unknown>) => void) =>
                    this.listeners.delete(listener),
                postMessage: (data: unknown) => {
                    if (typeof data === 'object' && data !== null) {
                        if ('command' in data && typeof data.command === 'string') {
                            postedKinds.push(data.command);
                        } else if ('type' in data && typeof data.type === 'string') {
                            postedKinds.push(data.type);
                        }
                    }
                    if (
                        typeof data === 'object' &&
                        data !== null &&
                        'command' in data &&
                        data.command !== 'initialize-fallback-control'
                    ) {
                        queued.push(data);
                        return;
                    }
                    processor.port.onmessage?.({ data });
                },
            };
            constructor(_context: BaseAudioContext, _name: string, options: unknown) {
                worklets.push(this);
                processor = new Processor(options);
                processor.port.postMessage = vi.fn((data: unknown) => {
                    const event = new MessageEvent('message', { data });
                    this.port.onmessage?.(event);
                    for (const listener of [...this.listeners]) {
                        listener(event);
                    }
                });
            }
        }
        vi.stubGlobal('AudioWorkletNode', WorkletNode);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    function consumeNext(): void {
        const data = queued.shift();
        expect(data).toBeDefined();
        processor.port.onmessage?.({ data });
    }

    function buildStrategy(parameterValues: Record<string, number> = { neuralMix: 1 }) {
        return createNativeDspStrategy(new OfflineContext() as unknown as BaseAudioContext, {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues,
        });
    }

    it('keeps construction and render admission pending until the real receiver consumes setup', async () => {
        let renderStarted = false;
        const building = buildStrategy().then((strategy) => {
            renderStarted = true;
            return strategy;
        });
        await vi.waitFor(() => expect(queued.length).toBeGreaterThan(0));

        expect(grinderSetParamCalls).toEqual([]);
        expect(renderStarted).toBe(false);

        consumeNext();
        expect(grinderSetParamCalls).toEqual([{ name: 'neuralMix', value: 1 }]);
        expect(renderStarted).toBe(false);
        consumeNext();
        const strategy = await building;
        expect(renderStarted).toBe(true);
        strategy.destroy();
    });

    function record(value: unknown): Record<string, unknown> {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
            throw new Error('Expected a control record');
        }
        return value as Record<string, unknown>;
    }

    it('completes an empty captured setup without consuming a control sequence', async () => {
        const building = buildStrategy({});
        await vi.waitFor(() => expect(queued).toHaveLength(1));
        consumeNext();
        const strategy = await building;
        expect(grinderSetParamCalls).toEqual([]);
        strategy.destroy();
    });

    it.each(['generation', 'target', 'sequence', 'render-started'] as const)(
        'refuses a setup completion with invalid %s and releases the unusable node',
        async (invalid) => {
            const building = buildStrategy();
            const rejected = expect(building).rejects.toMatchObject({
                failureKind: 'offline-grinder-setup',
                cause: expect.objectContaining({ message: expect.stringContaining('not completely consumed') }),
            });
            await vi.waitFor(() => expect(queued).toHaveLength(2));
            consumeNext();
            const completion = record(queued.shift());
            if (invalid === 'target') {
                completion.target = { ...record(completion.target), deviceId: 'other-device' };
            } else if (invalid === 'render-started') {
                vi.stubGlobal('currentFrame', 128);
            } else {
                const correlation = record(completion.correlation);
                if (invalid === 'generation') {
                    correlation.workletGeneration = -1;
                } else {
                    correlation.controlSequence = 2;
                }
            }
            processor.port.onmessage?.({ data: completion });
            await rejected;
            expect(worklets[0]!.port.close).toHaveBeenCalledOnce();
            expect(worklets[0]!.disconnect).toHaveBeenCalledOnce();
            expect(processor.port.postMessage).not.toHaveBeenCalledWith(
                expect.objectContaining({ phase: 'offline-grinder-setup' })
            );
        }
    );

    it('refuses a skipped invalid setter even when a later valid setter reaches the final sequence', async () => {
        const building = buildStrategy({ neuralMix: 1, neuralModelSlot: 2 });
        const rejected = expect(building).rejects.toMatchObject({
            failureKind: 'offline-grinder-setup',
            cause: expect.objectContaining({ message: expect.stringContaining('not completely consumed') }),
        });
        await vi.waitFor(() => expect(queued).toHaveLength(3));
        const original = record(queued.shift());
        const invalid = { ...original, target: { ...record(original.target), deviceId: 'other-device' } };
        processor.port.onmessage?.({ data: invalid });
        consumeNext();
        consumeNext();
        await rejected;
        expect(grinderSetParamCalls).toEqual([{ name: 'neuralModelSlot', value: 2 }]);
    });

    it('preserves the startup cause when releasing the new node throws', async () => {
        const building = buildStrategy();
        const rejected = expect(building).rejects.toMatchObject({
            failureKind: 'offline-grinder-setup',
            cause: expect.objectContaining({ message: expect.stringContaining('not completely consumed') }),
        });
        await vi.waitFor(() => expect(queued).toHaveLength(2));
        worklets[0]!.port.close.mockImplementation(() => {
            throw new Error('close failed');
        });
        consumeNext();
        const completion = record(queued.shift());
        completion.correlation = { ...record(completion.correlation), controlSequence: 2 };
        processor.port.onmessage?.({ data: completion });
        await rejected;
        expect(worklets[0]!.port.close).toHaveBeenCalledOnce();
    });

    async function startNodeSetup() {
        const node = await createGrinderNode(
            new OfflineContext() as unknown as BaseAudioContext,
            undefined,
            undefined,
            target
        );
        await node.ready;
        node.setParam('neuralCustomOutputTrim', 0.2);
        if (!node.completeOfflineSetup) {
            throw new Error('Offline node did not expose setup completion');
        }
        return { node, checking: node.completeOfflineSetup() };
    }

    it.each(['generation', 'target'] as const)('rejects a mismatched %s acknowledgement', async (invalid) => {
        const { node, checking } = await startNodeSetup();
        const rejected = expect(checking).rejects.toThrow('acknowledgement is invalid');
        const completion = record(queued[1]);
        let responseTarget = completion.target;
        let correlation = completion.correlation;
        if (invalid === 'target') {
            responseTarget = { ...target, deviceId: 'other' };
        } else {
            correlation = { ...record(completion.correlation), workletGeneration: -1 };
        }
        worklets[0]!.port.onmessage?.(
            new MessageEvent('message', {
                data: {
                    ...completion,
                    type: 'ready',
                    phase: 'offline-grinder-setup',
                    sampleFrame: 0,
                    target: responseTarget,
                    correlation,
                },
            })
        );
        await rejected;
        node.destroy();
    });

    it.each(['disposed', 'error', 'processorerror'] as const)('rejects %s while setup is pending', async (failure) => {
        const { node, checking } = await startNodeSetup();
        const rejected = expect(checking).rejects.toThrow(/destroyed|failed/);
        if (failure === 'disposed') {
            node.destroy();
        } else if (failure === 'error') {
            worklets[0]!.port.onmessage?.(
                new MessageEvent('message', { data: { type: 'error', message: 'processor failed' } })
            );
        } else {
            worklets[0]!.onprocessorerror?.();
        }
        await rejected;
        node.destroy();
        await expect(node.completeOfflineSetup?.()).rejects.toThrow(/destroyed|failed/);
    });

    it('times out a missing receiver response and reuses the same bounded request', async () => {
        vi.useFakeTimers();
        const { node, checking } = await startNodeSetup();
        expect(node.completeOfflineSetup?.()).toBe(checking);
        const rejected = expect(checking).rejects.toThrow('offline setup init timeout');
        await vi.advanceTimersByTimeAsync(10_000);
        await rejected;
        expect(queued).toHaveLength(2);
        node.destroy();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('applies an offline NAM neural patch before completeOfflineSetup and queries post-hydration latency before admission', async () => {
        setGrinderLatencySamplesAfterSetParam(32);
        setGrinderLatencySamplesAfterLoadModel(192);
        const modelJson = '{"architecture":"Linear","config":{"receptive_field":2,"bias":false},"weights":[0.25,-0.5]}';
        let admitted = false;
        const building = createNativeDspStrategy(
            new OfflineContext() as unknown as BaseAudioContext,
            {
                id: 'grinder-1',
                name: 'Grinder',
                type: 'grinder',
                bypassed: false,
                parameterValues: { neuralModelMode: 1, neuralCustomOutputTrim: 0.2 },
            },
            async ({ applyPatch }) => {
                expect(applyPatch).toBeTypeOf('function');
                applyPatch?.({
                    neuralModelMode: 'imported',
                    profile: { preferredTier: 'standard', outputTrim: 0.2, modelDigest: 'digest-1' },
                    modelJson,
                });
            }
        ).then((strategy) => {
            admitted = true;
            return strategy;
        });

        await vi.waitFor(() => expect(queued).toHaveLength(4));
        expect(queued.map((message) => record(message).command)).toEqual([
            'set-fallback-param',
            'set-fallback-param',
            'apply-grinder-neural-patch',
            'complete-offline-grinder-setup',
        ]);
        expect(postedKinds).not.toContain('report-latency');

        // Replayed params alone do not admit rendering, load the model, or query latency.
        consumeNext();
        consumeNext();
        expect(grinderLoadModelCalls).toEqual([]);
        expect(postedKinds).not.toContain('report-latency');
        expect(admitted).toBe(false);

        // Neural patch loads the real NAM model before setup completes; latency query still waits for setup completion.
        consumeNext();
        expect(grinderLoadModelCalls).toEqual([modelJson]);
        expect(postedKinds).not.toContain('report-latency');
        expect(admitted).toBe(false);

        // Setup acknowledgement now triggers report-latency and admits rendering with the post-hydration NAM latency.
        consumeNext();
        const strategy = await building;
        expect(admitted).toBe(true);
        const patchIdx = postedKinds.indexOf('apply-grinder-neural-patch');
        const setupIdx = postedKinds.indexOf('complete-offline-grinder-setup');
        const latencyIdx = postedKinds.indexOf('report-latency');
        expect(patchIdx).toBeGreaterThanOrEqual(0);
        expect(setupIdx).toBeGreaterThan(patchIdx);
        expect(latencyIdx).toBeGreaterThan(setupIdx);
        expect(strategy.offlineLatencySamples).toBe(192);
        strategy.destroy();
    });

    it('fails fast with OfflineGrinderSetupError when the offline worklet rejects corrupt NAM JSON', async () => {
        setGrinderModelRejection('unsupported NAM architecture "Corrupt"');
        const building = createNativeDspStrategy(
            new OfflineContext() as unknown as BaseAudioContext,
            {
                id: 'grinder-1',
                name: 'Grinder',
                type: 'grinder',
                bypassed: false,
                parameterValues: { neuralModelMode: 1 },
            },
            async ({ applyPatch }) => {
                applyPatch?.({
                    neuralModelMode: 'imported',
                    profile: { preferredTier: 'standard' },
                    modelJson: '{"architecture":"Corrupt"}',
                });
            }
        );
        const rejected = expect(building).rejects.toMatchObject({
            failureKind: 'offline-grinder-setup',
            cause: expect.objectContaining({ message: expect.stringContaining('unsupported NAM architecture') }),
        });

        await vi.waitFor(() => expect(queued).toHaveLength(3));
        consumeNext();
        consumeNext();
        await rejected;
        expect(worklets[0]!.port.close).toHaveBeenCalledOnce();
        expect(worklets[0]!.disconnect).toHaveBeenCalledOnce();
    });

    it('fails fast with OfflineGrinderSetupError and destroys the node when pre-setup hydration rejects', async () => {
        const building = createNativeDspStrategy(
            new OfflineContext() as unknown as BaseAudioContext,
            {
                id: 'grinder-1',
                name: 'Grinder',
                type: 'grinder',
                bypassed: false,
                parameterValues: { neuralModelMode: 1, neuralCustomModelDigest0: 0x1234 },
            },
            async () => {
                throw new Error('Imported Grinder NAM content is unavailable in the neural library');
            }
        );

        await expect(building).rejects.toMatchObject({
            failureKind: 'offline-grinder-setup',
            cause: expect.objectContaining({
                message: 'Imported Grinder NAM content is unavailable in the neural library',
            }),
        });
        expect(worklets[0]!.port.close).toHaveBeenCalledOnce();
        expect(worklets[0]!.disconnect).toHaveBeenCalledOnce();
    });

    it('preserves an existing OfflineGrinderSetupError without double-wrapping it on pre-setup hydration failure', async () => {
        const originalError = createOfflineGrinderSetupError(new Error('already wrapped NAM error'));
        const building = createNativeDspStrategy(
            new OfflineContext() as unknown as BaseAudioContext,
            {
                id: 'grinder-1',
                name: 'Grinder',
                type: 'grinder',
                bypassed: false,
                parameterValues: { neuralModelMode: 1, neuralCustomModelDigest0: 0x1234 },
            },
            async () => {
                throw originalError;
            }
        );

        const caught = await building.catch((error: unknown) => error);
        expect(caught).toBe(originalError);
        expect(worklets[0]!.port.close).toHaveBeenCalledOnce();
        expect(worklets[0]!.disconnect).toHaveBeenCalledOnce();
    });

    it('drops trailing neuralModelSlot when replaying a cleared-digest legacy imported Grinder offline', async () => {
        const building = buildStrategy({
            neuralCustomAsymmetry: -0.1,
            neuralCustomContourMix: 0.3,
            neuralCustomInputDrive: 1.8,
            neuralCustomLstmBias: 0.05,
            neuralCustomModelDigest0: -1,
            neuralCustomModelDigest1: -1,
            neuralCustomModelDigest2: -1,
            neuralCustomModelDigest3: -1,
            neuralCustomOutputTrim: 0.9,
            neuralCustomTier: 1,
            neuralModelMode: 1,
            neuralModelSlot: 1,
        });

        await vi.waitFor(() => expect(queued.length).toBeGreaterThan(1));
        while (queued.length > 0) {
            consumeNext();
        }
        const strategy = await building;

        expect(grinderSetParamCalls).toContainEqual({ name: 'neuralModelMode', value: 1 });
        expect(grinderSetParamCalls).toContainEqual({ name: 'neuralCustomInputDrive', value: 1.8 });
        expect(grinderSetParamCalls.some(({ name }) => name === 'neuralModelSlot')).toBe(false);
        strategy.destroy();
    });

    it('drops trailing stale neuralCustom* keys when replaying a reverted built-in Grinder offline', async () => {
        const building = buildStrategy({
            neuralModelMode: 0,
            neuralModelSlot: 0,
            neuralCustomTier: 1,
            neuralCustomInputDrive: 2.5,
            neuralCustomOutputTrim: 0.4,
        });

        await vi.waitFor(() => expect(queued).toHaveLength(3));
        while (queued.length > 0) {
            consumeNext();
        }
        const strategy = await building;

        expect(grinderSetParamCalls).toEqual([
            { name: 'neuralModelMode', value: 0 },
            { name: 'neuralModelSlot', value: 0 },
        ]);
        expect(grinderSetParamCalls.some(({ name }) => name.startsWith('neuralCustom'))).toBe(false);
        strategy.destroy();
    });

    it('treats exact neuralModelMode 0.5 boundary as built-in offline replay, dropping neuralCustom* keys', async () => {
        const building = buildStrategy({
            neuralModelMode: 0.5,
            neuralModelSlot: 2,
            neuralCustomTier: 1,
            neuralCustomInputDrive: 2.2,
        });

        await vi.waitFor(() => expect(queued).toHaveLength(3));
        while (queued.length > 0) {
            consumeNext();
        }
        const strategy = await building;

        expect(grinderSetParamCalls).toEqual([
            { name: 'neuralModelMode', value: 0.5 },
            { name: 'neuralModelSlot', value: 2 },
        ]);
        expect(grinderSetParamCalls.some(({ name }) => name.startsWith('neuralCustom'))).toBe(false);
        strategy.destroy();
    });
});
