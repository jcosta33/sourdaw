import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { asBaseAudioContext, createMockAudioContext } from '#/helpers/__tests__/audioContext.mock';
import { requestWorkletReady } from '#/infra/audioWorklet/requestWorkletReady';

import { CRUST_OFFLINE_AUTOMATION_READY } from '../../models/CrustOfflineAutomation';
import { NativeDspDeviceStrategy } from '../../repositories/deviceStrategy/NativeDspDeviceStrategy';
import { scheduleTrackAutomation } from '../../repositories/offlineScheduler/automationScheduling';
import { registerOfflineWorkletPlan } from '../../repositories/offlineScheduler/offlineWorkletPlans';
import { renderInSegments } from '../../useCases/offlineRender/renderInSegments';
import { createCrustNode } from '../CrustNode';

vi.mock('#/infra/audioWorklet/requestWorkletReady', () => ({ requestWorkletReady: vi.fn() }));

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
vi.mock('../pluginHostingErrors', () => ({ requireSharedArrayBuffer: vi.fn() }));
vi.mock('../telemetryAllocator', async () => {
    const actual = await vi.importActual<typeof import('../telemetryAllocator')>('../telemetryAllocator');
    return { ...actual, telemetryAllocator: { allocateSlot: vi.fn(() => null), releaseSlot: vi.fn() } };
});
vi.mock('../../worklets/crustProcessor.ts?worker&url', () => ({ default: 'crust-processor-url' }));

describe('createCrustNode control protocol', () => {
    let postMessage: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        postMessage = vi.fn();
        class FakeWorkletNode {
            port = { postMessage, onmessage: null as ((event: MessageEvent) => void) | null, close: vi.fn() };
            connect = vi.fn();
            disconnect = vi.fn();
        }
        class FakeAudioContext {}
        vi.stubGlobal('AudioWorkletNode', FakeWorkletNode);
        vi.stubGlobal('AudioContext', FakeAudioContext);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.clearAllMocks();
    });

    function offlineFixture() {
        const buffer = { length: 512, sampleRate: 48_000 };
        class FakeOfflineContext {
            length = buffer.length;
            sampleRate = buffer.sampleRate;
            startRendering = vi.fn().mockResolvedValue(buffer);
            close = vi.fn().mockResolvedValue(undefined);
        }
        vi.stubGlobal('OfflineAudioContext', FakeOfflineContext);
        const fake = new FakeOfflineContext();
        const ctx = fake as unknown as OfflineAudioContext;
        const cancelSource = {
            isCancelled: () => false,
            createCancelError: () => new Error('Bounce cancelled'),
        };
        const render = () =>
            renderInSegments({
                offlineCtx: ctx,
                durationSeconds: ctx.length / ctx.sampleRate,
                timeoutMs: 20_000,
                cancelSource,
            });
        const create = () =>
            createCrustNode(ctx, undefined, undefined, undefined, undefined, (worklet, admit) =>
                registerOfflineWorkletPlan(ctx, worklet, admit)
            );
        return { fake, create, render, buffer };
    }

    it('admits one copied plan before rendering and aborts its lifetime on teardown', async () => {
        const { fake, create, render, buffer } = offlineFixture();
        const receipt = Promise.withResolvers<void>();
        const request = vi.mocked(requestWorkletReady);
        request.mockReturnValue(receipt.promise);
        const node = await create();
        const segment = { startFrame: 133, endFrame: 512, startValue: 20, endValue: 50 };
        expect(node.acceptsScheduledParam('satMix')).toBe(true);
        expect(node.acceptsScheduledParam('truePeak')).toBe(false);
        node.scheduleParam('satMix', [segment]);
        segment.startValue = 0;

        const exported = render();
        expect(fake.startRendering).not.toHaveBeenCalled();
        expect(request).toHaveBeenCalledExactlyOnceWith(
            node.workletNode,
            {
                type: 'admit-crust-offline-automation',
                schemaVersion: 1,
                workletGeneration: expect.any(Number),
                parameter: 'satMix',
                horizon: 512,
                segments: [{ ...segment, startValue: 20 }],
            },
            'Crust offline automation admission',
            { signal: expect.any(AbortSignal), readyMessageType: CRUST_OFFLINE_AUTOMATION_READY }
        );
        const options = request.mock.calls[0]?.[3];
        receipt.resolve();
        await expect(exported).resolves.toBe(buffer);
        expect(fake.startRendering).toHaveBeenCalledOnce();

        node.destroy();
        expect(options?.signal?.aborted).toBe(true);
    });

    it('uses the authored value at a selected start and shifts later edges by track compensation', async () => {
        const { create, render } = offlineFixture();
        const request = vi.mocked(requestWorkletReady);
        request.mockResolvedValue(undefined);
        const node = await create();
        const strategy = new NativeDspDeviceStrategy(node);
        const audio = asBaseAudioContext(createMockAudioContext());
        const sampleRate = 48_000;
        node.setParam('satMix', 43);

        scheduleTrackAutomation({
            lanes: [
                {
                    id: 'mix-lane',
                    trackId: 'track-1',
                    parameterId: 'crust-1:satMix',
                    parameterName: 'Sat Mix',
                    points: [
                        { beat: 0.5, value: 20, curve: 'step', tension: 0 },
                        { beat: 1 + 256 / 24_000, value: 60, curve: 'step', tension: 0 },
                    ],
                    enabled: true,
                    minValue: 0,
                    maxValue: 100,
                },
            ],
            trackId: 'track-1',
            trackGainNode: audio.createGain(),
            trackPanNode: audio.createStereoPanner(),
            deviceEntries: [{ deviceId: 'crust-1', deviceType: 'crust', strategy, contributesAudio: true }],
            durationSeconds: 512 / sampleRate,
            changes: [],
            regionStartSeconds: 0.5,
            regionStartBeat: 1,
            projectBeatToSeconds: (beat) => beat * 0.5,
            sampleRate,
            compensationDelaySec: 13 / sampleRate,
            slewTickSeconds: 0,
            deviceParameterLaw: {
                acceptsAutomation: ({ deviceId, parameterId }) => deviceId === 'crust-1' && parameterId === 'satMix',
                clampValue: ({ value }) => Math.min(100, Math.max(0, value)),
                quantiseValue: ({ value }) => Math.round(value),
            },
            resolveLaneCeiling: (lane) => lane.maxValue,
        });

        await render();
        expect(request.mock.calls[0]?.[1]).toMatchObject({
            segments: expect.arrayContaining([
                { startFrame: 0, endFrame: 13, startValue: 20, endValue: 20 },
                expect.objectContaining({ startFrame: 269, startValue: 60 }),
            ]),
        });
        node.destroy();
    });

    it('refuses the export before context start when admission fails', async () => {
        const { fake, create, render } = offlineFixture();
        vi.mocked(requestWorkletReady).mockRejectedValue(new Error('Crust offline automation init timeout'));
        const node = await create();
        node.scheduleParam('satMix', [{ startFrame: 0, endFrame: 512, startValue: 20, endValue: 50 }]);

        await expect(render()).rejects.toThrow('Crust offline automation init timeout');
        expect(fake.startRendering).not.toHaveBeenCalled();
        node.destroy();
    });

    it('renders the fixed-setting path directly when no schedule was staged', async () => {
        const { fake, create, render, buffer } = offlineFixture();
        const node = await create();
        node.setParam('satMix', 43);
        await expect(render()).resolves.toBe(buffer);
        expect(fake.startRendering).toHaveBeenCalledOnce();
        expect(requestWorkletReady).not.toHaveBeenCalled();
        node.destroy();
    });

    it('emits only the generated versioned control schema and rejects synthetic or scheduled input', async () => {
        const node = await createCrustNode(
            new (globalThis.AudioContext as unknown as new () => BaseAudioContext)(),
            undefined,
            undefined,
            { trackId: 'track-1', deviceId: 'crust-1', deviceType: 'crust', parameterIds: ['synthetic'] }
        );
        postMessage.mockClear();

        node.setParam('ceiling', -1);
        node.setParam('synthetic', 1);
        node.setParam('ceiling', -2, 48_000);
        node.setBypass(true);

        expect(postMessage).toHaveBeenCalledTimes(2);
        expect(postMessage).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({
                schemaVersion: 1,
                command: 'set-fallback-param',
                target: { trackId: 'track-1', deviceId: 'crust-1', deviceType: 'crust', parameterId: 'ceiling' },
                correlation: expect.objectContaining({ workletGeneration: expect.any(Number), controlSequence: 1 }),
                scheduling: { targetFrame: null, deadlineFrame: null },
            })
        );
        expect(postMessage).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({ target: expect.objectContaining({ parameterId: 'bypass' }), value: 1 })
        );
    });
});
