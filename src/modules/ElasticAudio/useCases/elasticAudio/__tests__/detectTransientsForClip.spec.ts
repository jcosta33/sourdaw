import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { preferencesStore } from '#/modules/Preferences/stores';
import { defaultPreferences } from '#/modules/Preferences/useCases';
import { tempoMapStore, type TempoMapStoreState } from '#/modules/Transport/stores';

import { elasticAudioStore, defaultElasticAudioState } from '../../../stores/elasticAudio';
import { cancelTransientDetection } from '../cancelTransientDetection';
import { detectTransientsForClip } from '../detectTransientsForClip';
import { setElasticRootIdentityProvider } from '../setElasticRootIdentityProvider';
import { transientDetectionLifecycle } from '../transientDetectionLifecycle';

type TempoChange = TempoMapStoreState['changes'][number];

const mocks = vi.hoisted(() => ({ read: vi.fn(), root: 'root-1', tempo: 120 }));
vi.mock('../readProductTransientOnsets', () => ({ readProductTransientOnsets: mocks.read }));
vi.mock('#/modules/Project/stores', () => ({ getSettledProjectId: () => 'project-1' }));
vi.mock('#/modules/Transport/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/stores')>()),
    transportStore: {
        get value() {
            return { tempo: mocks.tempo };
        },
    },
}));

const taskChannels: MessageChannel[] = [];
afterEach(() => {
    for (const channel of taskChannels.splice(0)) {
        channel.port1.close();
        channel.port2.close();
    }
});

function controlCommitTask() {
    const frame = Promise.withResolvers<FrameRequestCallback>();
    const posted = Promise.withResolvers<void>();
    const channel = new MessageChannel();
    taskChannels.push(channel);
    const closeReceiver = vi.spyOn(channel.port1, 'close');
    const closeSender = vi.spyOn(channel.port2, 'close');
    vi.spyOn(globalThis, 'MessageChannel').mockImplementation(function () {
        return channel;
    });
    vi.spyOn(channel.port2, 'postMessage').mockImplementation(() => posted.resolve());
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
        frame.resolve(callback);
        return 1;
    });
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => undefined);
    return { frame: frame.promise, posted: posted.promise, channel, closeReceiver, closeSender };
}

describe('product transient Worker source lifetime', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        preferencesStore.trySet(defaultPreferences);
        mocks.root = 'root-1';
        setElasticRootIdentityProvider(() => mocks.root);
        mocks.tempo = 120;
        elasticAudioStore.set({ ...defaultElasticAudioState, openClipId: 'clip-1' });
        mocks.read.mockResolvedValue({
            status: 'complete',
            hits: [],
            identity: { clipId: 'clip-1' },
            isCurrent: () => true,
        });
    });
    afterEach(() => {
        cancelTransientDetection('clip-1');
        setElasticRootIdentityProvider(null);
        tempoMapStore.trySet({ changes: [] });
        trackStore.trySet({ tracks: [], selectedTrackId: null, ghostClips: [] });
        vi.restoreAllMocks();
        vi.useRealTimers();
    });
    it('returns Worker analysis without writing Arrangement and captures tempo', async () => {
        const result = await detectTransientsForClip('clip-1', 0.82);
        expect(mocks.read).toHaveBeenCalledWith(
            expect.objectContaining({ sensitivity: 0.82, maxChannelSamples: 12_000_000 })
        );
        expect(result.status).toBe('complete');
        if (result.status !== 'complete') {
            throw new Error('Expected completed analysis');
        }
        expect(result.tempo).toBe(120);
        expect(result.isCurrent()).toBe(true);
        mocks.tempo = 128;
        expect(result.isCurrent()).toBe(false);
    });
    it('keeps a completed read of the named clip current when the editor opens another clip', async () => {
        const result = await detectTransientsForClip('clip-1', 0.5);
        if (result.status !== 'complete') {
            throw new Error('Expected completed analysis');
        }

        elasticAudioStore.set({ ...defaultElasticAudioState, openClipId: 'clip-2' });

        expect(result.isCurrent()).toBe(true);
    });
    it.each(['root', 'cancel', 'successor', 'preference'] as const)(
        'revokes an earlier completed read on %s',
        async (change) => {
            const result = await detectTransientsForClip('clip-1', 0.5);
            if (result.status !== 'complete') {
                throw new Error('Expected completed analysis');
            }
            if (change === 'root') {
                mocks.root = 'root-2';
            }
            if (change === 'preference') {
                preferencesStore.trySet({ ...defaultPreferences, elasticTransientSensitivity: 0.82 });
            }
            if (change === 'cancel') {
                cancelTransientDetection('clip-1');
            }
            if (change === 'successor') {
                await detectTransientsForClip('clip-1', 0.82);
            }
            expect(result.isCurrent()).toBe(false);
        }
    );
    it('fails closed without a provider before starting the Worker and allows configured retry', async () => {
        const previous = await detectTransientsForClip('clip-1', 0.5);
        if (previous.status !== 'complete') {
            throw new Error('Expected completed analysis');
        }
        mocks.read.mockClear();
        setElasticRootIdentityProvider(null);
        expect(await detectTransientsForClip('clip-1', 0.5)).toEqual({ status: 'failed', code: 'stale-source' });
        expect(mocks.read).not.toHaveBeenCalled();
        expect(previous.isCurrent()).toBe(false);
        setElasticRootIdentityProvider(() => mocks.root);
        expect((await detectTransientsForClip('clip-1', 0.5)).status).toBe('complete');
    });
    it.each(['removed', 'replaced'] as const)('revokes a completed read when the provider is %s', async (change) => {
        const result = await detectTransientsForClip('clip-1', 0.5);
        if (result.status !== 'complete') {
            throw new Error('Expected completed analysis');
        }
        if (change === 'removed') {
            setElasticRootIdentityProvider(null);
        } else {
            setElasticRootIdentityProvider(() => mocks.root);
        }
        expect(result.isCurrent()).toBe(false);
    });
    it('binds unchanged completion to the current controller and exact invocation revision', async () => {
        const first = await detectTransientsForClip('clip-1', 0.5);
        if (first.status !== 'complete') {
            throw new Error('Expected completed first analysis');
        }
        const revision = transientDetectionLifecycle.revision('clip-1');
        expect(first.completeUnchanged()).toBe(true);
        expect(transientDetectionLifecycle.readCompletion('clip-1', revision)).toEqual({
            status: 'unchanged',
            revision,
        });
        expect(transientDetectionLifecycle.readCompletion('clip-1', revision + 1)).toBeUndefined();
        const successor = await detectTransientsForClip('clip-1', 0.5);
        if (successor.status !== 'complete') {
            throw new Error('Expected completed successor analysis');
        }
        expect(first.completeUnchanged()).toBe(false);
        expect(transientDetectionLifecycle.readCompletion('clip-1', revision)).toBeUndefined();
        expect(transientDetectionLifecycle.readCompletion('clip-1', revision + 1)).toBeUndefined();
        expect(successor.completeUnchanged()).toBe(true);
        cancelTransientDetection('clip-1');
        expect(successor.completeUnchanged()).toBe(false);
        expect(transientDetectionLifecycle.readCompletion('clip-1', revision + 1)).toBeUndefined();
    });

    it('propagates Worker failure and allows retry', async () => {
        mocks.read.mockResolvedValueOnce({ status: 'failed', code: 'analysis-failed' });
        expect(await detectTransientsForClip('clip-1', 0.5)).toEqual({ status: 'failed', code: 'analysis-failed' });
        expect((await detectTransientsForClip('clip-1', 0.5)).status).toBe('complete');
    });

    function placeClipAtBeat(startBeat: number, changes: TempoChange[]): void {
        trackStore.trySet({
            tracks: [
                {
                    id: 'track-1',
                    name: 'Audio',
                    type: 'audio',
                    clips: [
                        {
                            id: 'clip-1',
                            trackId: 'track-1',
                            type: 'audio',
                            audioBufferId: 'buf-1',
                            startBeat,
                            endBeat: startBeat + 8,
                            name: 'Clip',
                            notes: [],
                            color: '#888',
                            muted: false,
                            loopEnabled: false,
                            loopLength: 8,
                        },
                    ],
                    muted: false,
                    solo: false,
                    armed: false,
                    volume: 1,
                    pan: 0,
                    color: '#888',
                    height: 60,
                    collapsed: false,
                    effects: [],
                    sends: [],
                    inputMonitor: false,
                } as unknown as NonNullable<typeof trackStore.value>['tracks'][number],
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        tempoMapStore.trySet({ changes });
    }

    it('captures clip-start tempo from tempoMapStore on a stepped tempo change', async () => {
        mocks.tempo = 120;
        placeClipAtBeat(4, [
            { id: 'base', beat: 0, tempo: 120, curve: 'instant' },
            { id: 'half', beat: 4, tempo: 60, curve: 'instant' },
        ]);

        const result = await detectTransientsForClip('clip-1', 0.5);
        expect(result.status).toBe('complete');
        if (result.status !== 'complete') {
            throw new Error('Expected completed analysis');
        }
        expect(result.tempo).toBe(60);
        expect(result.isCurrent()).toBe(true);
    });

    it('captures clip-start tempo from tempoMapStore on a linear tempo ramp', async () => {
        mocks.tempo = 120;
        placeClipAtBeat(2, [
            { id: 'start', beat: 0, tempo: 60, curve: 'linear' },
            { id: 'end', beat: 4, tempo: 120, curve: 'instant' },
        ]);

        const result = await detectTransientsForClip('clip-1', 0.5);
        expect(result.status).toBe('complete');
        if (result.status !== 'complete') {
            throw new Error('Expected completed analysis');
        }
        expect(result.tempo).toBe(90);
        expect(result.isCurrent()).toBe(true);
    });

    it('revokes isCurrent and aborts in-flight detection when tempoMapStore changes the clip-start tempo', async () => {
        mocks.tempo = 120;
        placeClipAtBeat(4, [
            { id: 'base', beat: 0, tempo: 120, curve: 'instant' },
            { id: 'half', beat: 4, tempo: 60, curve: 'instant' },
        ]);
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        let observedSignal: AbortSignal | undefined;
        mocks.read.mockImplementationOnce(async (input: { signal?: AbortSignal }) => {
            observedSignal = input.signal;
            entered.resolve();
            await release.promise;
            return { status: 'complete', hits: [], identity: { clipId: 'clip-1' }, isCurrent: () => true };
        });

        const request = detectTransientsForClip('clip-1', 0.5);
        await entered.promise;
        expect(observedSignal?.aborted).toBe(false);

        tempoMapStore.trySet({
            changes: [
                { id: 'base', beat: 0, tempo: 120, curve: 'instant' },
                { id: 'changed', beat: 4, tempo: 90, curve: 'instant' },
            ],
        });
        expect(observedSignal?.aborted).toBe(true);

        release.resolve();
        const result = await request;
        expect(result.status === 'complete' ? result.isCurrent() : result.code === 'cancelled').toBe(
            result.status !== 'complete'
        );
    });
});

describe('scoped product preparation consumer', () => {
    beforeEach(() => {
        preferencesStore.trySet(defaultPreferences);
        mocks.root = 'root-1';
        mocks.tempo = 120;
        setElasticRootIdentityProvider(() => mocks.root);
        elasticAudioStore.set({ ...defaultElasticAudioState, openClipId: 'clip-1' });
        mocks.read.mockResolvedValue({
            status: 'complete',
            hits: [],
            identity: { clipId: 'clip-1' },
            isCurrent: () => true,
        });
    });
    afterEach(() => {
        cancelTransientDetection('clip-1');
        setElasticRootIdentityProvider(null);
        tempoMapStore.trySet({ changes: [] });
        trackStore.trySet({ tracks: [], selectedTrackId: null, ghostClips: [] });
        vi.restoreAllMocks();
        vi.useRealTimers();
    });
    it.each(['direct', 'consumer'] as const)('admits %s work in a host task after the visible frame', async (route) => {
        const task = controlCommitTask();
        let admitted = false;
        let request: Promise<boolean>;
        if (route === 'direct') {
            request = detectTransientsForClip('clip-1', 0.5).then((result) => {
                admitted = result.status === 'complete';
                return admitted;
            });
        } else {
            request = detectTransientsForClip('clip-1', 0.5, undefined, async (_ready, lifetime) => {
                admitted = await lifetime.waitForFrame();
                return admitted;
            }).then((result) => result.status === 'consumed' && result.value);
        }
        const frame = await task.frame;
        frame(0);
        expect(await Promise.race([task.posted.then(() => 'queued'), request.then(() => 'admitted')])).toBe('queued');
        expect(admitted).toBe(false);
        expect(task.channel.port1.onmessage).toBeTypeOf('function');
        task.channel.port1.onmessage?.(new MessageEvent('message'));
        expect(await request).toBe(true);
        expect(task.closeReceiver).toHaveBeenCalledOnce();
        expect(task.closeSender).toHaveBeenCalledOnce();
    });
    it('admits a hidden page without allocating a frame or task channel', async () => {
        const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
        const frame = vi.spyOn(globalThis, 'requestAnimationFrame');
        const channel = vi.spyOn(globalThis, 'MessageChannel');
        const request = await detectTransientsForClip('clip-1', 0.5, undefined, async (_ready, lifetime) =>
            lifetime.waitForFrame()
        );
        expect(hidden).toHaveBeenCalled();
        expect(request).toEqual({ status: 'consumed', value: true });
        expect(frame).not.toHaveBeenCalled();
        expect(channel).not.toHaveBeenCalled();
    });
    it.each(['before-frame', 'queued'] as const)(
        'settles a page hidden %s and releases its task channel',
        async (phase) => {
            const task = controlCommitTask();
            const request = detectTransientsForClip('clip-1', 0.5, undefined, async (_ready, lifetime) =>
                lifetime.waitForFrame()
            );
            const frame = await task.frame;
            if (phase === 'queued') {
                frame(0);
                await task.posted;
            }
            const deliverQueuedTask = task.channel.port1.onmessage;
            vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
            document.dispatchEvent(new Event('visibilitychange'));
            expect(await request).toEqual({ status: 'consumed', value: true });
            frame(0);
            deliverQueuedTask?.call(task.channel.port1, new MessageEvent('message'));
            expect(task.closeReceiver).toHaveBeenCalledOnce();
            expect(task.closeSender).toHaveBeenCalledOnce();
        }
    );
    it.each(['before-frame', 'queued'] as const)(
        "completes the named clip's consumer when the editor opens another clip %s",
        async (phase) => {
            const task = controlCommitTask();
            const request = detectTransientsForClip('clip-1', 0.5, undefined, async (_ready, lifetime) =>
                lifetime.waitForFrame()
            );
            const frame = await task.frame;
            if (phase === 'queued') {
                frame(0);
                await task.posted;
            }

            elasticAudioStore.set({ ...defaultElasticAudioState, openClipId: 'clip-2' });
            if (phase === 'before-frame') {
                frame(0);
            }

            expect(await Promise.race([task.posted.then(() => 'queued'), request.then(() => 'settled')])).toBe(
                'queued'
            );
            task.channel.port1.onmessage?.(new MessageEvent('message'));
            expect(await request).toEqual({ status: 'consumed', value: true });
        }
    );
    it.each(['abort', 'preference', 'pagehide', 'root', 'source', 'deadline'] as const)(
        'refuses queued consumer work after %s revokes its lifetime',
        async (kind) => {
            vi.useFakeTimers();
            const task = controlCommitTask();
            const controller = new AbortController();
            let sourceCurrent = true;
            mocks.read.mockResolvedValueOnce({
                status: 'complete',
                hits: [],
                identity: { clipId: 'clip-1' },
                isCurrent: () => sourceCurrent,
            });
            const request = detectTransientsForClip('clip-1', 0.5, controller.signal, async (_ready, lifetime) =>
                lifetime.waitForFrame()
            );
            const frame = await task.frame;
            frame(0);
            expect(await Promise.race([task.posted.then(() => 'queued'), request.then(() => 'admitted')])).toBe(
                'queued'
            );
            const deliverQueuedTask = task.channel.port1.onmessage;
            expect(deliverQueuedTask).toBeTypeOf('function');
            if (kind === 'abort') {
                controller.abort();
            }
            if (kind === 'preference') {
                preferencesStore.trySet({ ...defaultPreferences, elasticTransientSensitivity: 0.82 });
            }
            if (kind === 'pagehide') {
                window.dispatchEvent(new Event('pagehide'));
            }
            if (kind === 'root') {
                mocks.root = 'root-2';
            }
            if (kind === 'source') {
                sourceCurrent = false;
            }
            if (kind === 'deadline') {
                await vi.advanceTimersByTimeAsync(30_001);
            }
            deliverQueuedTask?.call(task.channel.port1, new MessageEvent('message'));
            let expected: { status: 'failed'; code: 'analysis-timed-out' } | { status: 'consumed'; value: boolean } = {
                status: 'consumed',
                value: false,
            };
            if (kind === 'deadline') {
                expected = { status: 'failed', code: 'analysis-timed-out' };
            }
            expect(await request).toEqual(expected);
            expect(task.closeReceiver).toHaveBeenCalledOnce();
            expect(task.closeSender).toHaveBeenCalledOnce();
            expect(vi.getTimerCount()).toBe(0);
        }
    );
    it.each(['abort', 'preference', 'pagehide'] as const)(
        'keeps cancellation ownership during an admitted consumer await: %s',
        async (kind) => {
            vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
            vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(() => 1);
            const cancelled = vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => undefined);
            const controller = new AbortController();
            const entered = Promise.withResolvers<void>();
            const request = detectTransientsForClip('clip-1', 0.5, controller.signal, async (_ready, lifetime) => {
                entered.resolve();
                return lifetime.waitForFrame();
            });
            await entered.promise;
            if (kind === 'abort') {
                controller.abort();
            }
            if (kind === 'preference') {
                preferencesStore.trySet({ ...defaultPreferences, elasticTransientSensitivity: 0.82 });
            }
            if (kind === 'pagehide') {
                window.dispatchEvent(new Event('pagehide'));
            }
            expect(await request).toEqual({ status: 'consumed', value: false });
            expect(cancelled).toHaveBeenCalled();
        }
    );
    it('settles the bounded request deadline without a frame and removes the consumer listeners', async () => {
        vi.useFakeTimers();
        vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
        vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(() => 1);
        vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => undefined);
        const entered = Promise.withResolvers<void>();
        const request = detectTransientsForClip('clip-1', 0.5, undefined, async (_ready, lifetime) => {
            entered.resolve();
            return lifetime.waitForFrame();
        });
        await entered.promise;
        await vi.advanceTimersByTimeAsync(30_001);
        expect(await request).toEqual({ status: 'failed', code: 'analysis-timed-out' });
        expect(vi.getTimerCount()).toBe(0);
    });
    it.each(['success', 'refusal', 'consumer-error'] as const)(
        'disposes the exact source ownership observer on %s',
        async (outcome) => {
            const unsubscribe = vi.fn();
            const subscribe = vi.spyOn(trackStore, 'subscribe').mockReturnValue(unsubscribe);
            mocks.read.mockImplementationOnce(
                async (input: { observeSourceOwnership?: (current: () => boolean) => void }) => {
                    input.observeSourceOwnership?.(() => true);
                    if (outcome === 'refusal') {
                        return { status: 'failed', code: 'stale-source' };
                    }
                    return { status: 'complete', hits: [], identity: { clipId: 'clip-1' }, isCurrent: () => true };
                }
            );
            const request = detectTransientsForClip('clip-1', 0.5, undefined, async (ready) => {
                if (outcome === 'consumer-error') {
                    throw new Error('consumer stopped');
                }
                return ready.isCurrent();
            });
            const settled = request.then(
                (value) => ({ ok: true as const, value }),
                (error: Error) => ({ ok: false as const, message: error.message })
            );
            const expectedByOutcome = {
                'consumer-error': { ok: false, message: 'consumer stopped' },
                refusal: { ok: true, value: { status: 'failed', code: 'stale-source' } },
                success: { ok: true, value: { status: 'consumed', value: true } },
            };
            expect(await settled).toEqual(expectedByOutcome[outcome]);
            expect(subscribe).toHaveBeenCalledOnce();
            expect(unsubscribe).toHaveBeenCalledOnce();
        }
    );

    it('keeps source revocation latched through an awaited consumer and rejects aborted completion', async () => {
        let sourceCurrent = true;
        let sourceChanged: (() => void) | undefined;
        const unsubscribe = vi.fn();
        vi.spyOn(trackStore, 'subscribe').mockImplementation((listener) => {
            sourceChanged = () => listener(trackStore.value);
            return unsubscribe;
        });
        mocks.read.mockImplementationOnce(
            async (input: { observeSourceOwnership?: (current: () => boolean) => void }) => {
                input.observeSourceOwnership?.(() => sourceCurrent);
                return { status: 'complete', hits: [], identity: { clipId: 'clip-1' }, isCurrent: () => sourceCurrent };
            }
        );
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const request = detectTransientsForClip('clip-1', 0.5, undefined, async (ready, lifetime) => {
            entered.resolve();
            await release.promise;
            expect(lifetime.signal.aborted).toBe(true);
            expect(ready.completeUnchanged()).toBe(false);
            return ready.isCurrent();
        });
        await entered.promise;
        sourceChanged?.();
        sourceCurrent = false;
        sourceChanged?.();
        sourceCurrent = true;
        sourceChanged?.();
        release.resolve();
        expect(await request).toEqual({ status: 'consumed', value: false });
        expect(
            transientDetectionLifecycle.readCompletion('clip-1', transientDetectionLifecycle.revision('clip-1'))
        ).toBeUndefined();
        expect(unsubscribe).toHaveBeenCalledOnce();
    });

    it('releases subscriptions on consumer error and permits a truthful retry', async () => {
        const preferenceRelease = vi.fn();
        vi.spyOn(preferencesStore, 'subscribe').mockReturnValue(preferenceRelease);
        await expect(
            detectTransientsForClip('clip-1', 0.5, undefined, async () => {
                throw new Error('private preparation failed');
            })
        ).rejects.toThrow('private preparation failed');
        expect(preferenceRelease).toHaveBeenCalledOnce();
        expect(await detectTransientsForClip('clip-1', 0.5, undefined, async (ready) => ready.isCurrent())).toEqual({
            status: 'consumed',
            value: true,
        });
    });
});
