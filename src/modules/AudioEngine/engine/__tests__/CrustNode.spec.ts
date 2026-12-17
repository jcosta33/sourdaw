import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { requestWorkletReady } from '#/infra/audioWorklet/requestWorkletReady';

import { CRUST_OFFLINE_AUTOMATION_READY } from '../../models/CrustOfflineAutomation';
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
            { signal: expect.any(AbortSignal), readyMessageType: CRUST_OFFLINE_AUTOMATION_READY }
        );
        const options = request.mock.calls[0]?.[3];
        receipt.resolve();
        await expect(exported).resolves.toBe(buffer);
        expect(fake.startRendering).toHaveBeenCalledOnce();

        node.destroy();
        expect(options?.signal?.aborted).toBe(true);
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
