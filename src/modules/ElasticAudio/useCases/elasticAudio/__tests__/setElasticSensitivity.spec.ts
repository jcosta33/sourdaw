import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { logger } from '#/infra/logger/appLogger';
import { clipSelectionStore, defaultClipSelectionState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { audioBufferCache } from '#/modules/AudioEngine/stores';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import { preferencesStore } from '#/modules/Preferences/stores';
import { defaultPreferences, resetPreferences } from '#/modules/Preferences/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerExecutionResult } from '#/utils/handlerContract';

const mocks = vi.hoisted(() => ({
    execute:
        vi.fn<(action: AppAction, options?: { signal?: AbortSignal; onCommitted?: () => void }) => Promise<void>>(),
    cancel: vi.fn(),
    notify: vi.fn(),
    kernel: { execute: undefined as undefined | typeof import('#/modules/Command/useCases').executeAppAction },
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notify }));

vi.mock('#/modules/Command/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Command/useCases')>();
    mocks.kernel.execute = actual.executeAppAction;
    return { ...actual, executeAppAction: mocks.execute, executeUserAppAction: vi.fn() };
});
vi.mock('../cancelTransientDetection', () => ({ cancelTransientDetection: mocks.cancel }));

import { defaultElasticAudioState, elasticAudioStore } from '../../../stores/elasticAudio';
import { setElasticSensitivityRootIdentityCapture } from '../elasticSensitivityDependencies';
import { setElasticSensitivity } from '../setElasticSensitivity';
import { transientDetectionLifecycle } from '../transientDetectionLifecycle';

let rootIdentity = 'root-1';
let buffer: AudioBuffer;

function select(clipId: string | null): void {
    clipSelectionStore.set({ ...defaultClipSelectionState, selectedClipId: clipId });
}

/** Routes one detect dispatch through the real kernel, whose registered detector answers `outcome`. */
function dispatchThroughKernel(outcome: HandlerExecutionResult, before?: () => Promise<void>): void {
    clearHandlerRegistry();
    registerHandlerMap({
        detectTransients: createHandler<'detectTransients'>({
            undoable: false,
            describe: () => ({ label: 'Detect transients' }),
            previewExecution: 'unsupported-external',
            requiresAbortCompensation: false,
            execute: () => outcome,
        }),
    });
    mocks.execute.mockImplementationOnce(async (action, options) => {
        await before?.();
        await mocks.kernel.execute?.(action, options);
    });
}

function makeBuffer(): AudioBuffer {
    const samples = new Float32Array(100);
    return {
        length: samples.length,
        sampleRate: 48_000,
        numberOfChannels: 1,
        duration: samples.length / 48_000,
        getChannelData: () => samples,
        copyFromChannel: (destination) => destination.set(samples),
        copyToChannel: (source) => samples.set(source),
    };
}

describe('setElasticSensitivity', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        vi.useFakeTimers();
        mocks.execute.mockReset().mockImplementation(async (action, options) => {
            if (action.type !== 'detectTransients') {
                throw new Error('Expected a Detect command');
            }
            // The registered detector takes its invocation revision before acknowledging commit.
            transientDetectionLifecycle.cancel(action.payload.clipId);
            options?.onCommitted?.();
        });
        mocks.cancel.mockReset().mockImplementation((clipId: string) => transientDetectionLifecycle.cancel(clipId));
        mocks.notify.mockClear();
        rootIdentity = 'root-1';
        buffer = makeBuffer();
        setElasticSensitivityRootIdentityCapture(() => rootIdentity);
        vi.spyOn(audioBufferCache, 'get').mockImplementation((id) => (id.startsWith('buffer-') ? buffer : undefined));
        vi.spyOn(logger, 'error').mockImplementation(() => undefined);
        const track = createTrack({ id: 'track', name: 'Audio', kind: 'audio', withoutDefaultDevice: true });
        trackStore.set({
            tracks: [
                {
                    ...track,
                    clips: ['clip-1', 'clip-2'].map((id): ReturnType<typeof createTrack>['clips'][number] => ({
                        id,
                        trackId: track.id,
                        name: id,
                        type: 'audio',
                        audioBufferId: `buffer-${id}`,
                        startBeat: 0,
                        endBeat: 1,
                        fadeInBeats: 0,
                        fadeOutBeats: 0,
                        gain: 1,
                        color: '#123456',
                        locked: false,
                        muted: false,
                    })),
                },
            ],
            selectedTrackId: track.id,
        });
        select(null);
        elasticAudioStore.set({ ...defaultElasticAudioState });
        preferencesStore.trySet(defaultPreferences);
    });

    afterEach(async () => {
        await vi.runOnlyPendingTimersAsync();
        preferencesStore.trySet(defaultPreferences);
        agentProjectRepairStateStore.set(null);
        clearHandlerRegistry();
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    it('persists the last sensitivity for a fresh preferences store', async () => {
        const setting = setElasticSensitivity(0.82);

        expect(preferencesStore.value).toHaveProperty('elasticTransientSensitivity', 0.82);
        vi.advanceTimersByTime(150);
        await setting;

        vi.resetModules();
        const reloaded = (await import('#/modules/Preferences/stores')).preferencesStore;
        expect(reloaded.value).toHaveProperty('elasticTransientSensitivity', 0.82);
    });

    it('uses the reset preference when a pending detection fires', async () => {
        elasticAudioStore.set({ ...defaultElasticAudioState, openClipId: 'clip-1' });
        const pending = setElasticSensitivity(0.82);

        resetPreferences();
        vi.advanceTimersByTime(150);
        await pending;

        expect(mocks.execute).toHaveBeenCalledOnce();
        expect(mocks.execute).toHaveBeenCalledWith(
            { type: 'detectTransients', payload: { clipId: 'clip-1', sensitivity: 0.5 } },
            expect.objectContaining({ signal: expect.any(AbortSignal), onCommitted: expect.any(Function) })
        );
    });

    it('updates the canonical preference immediately', async () => {
        const setting = setElasticSensitivity(0.75);
        expect(preferencesStore.value?.elasticTransientSensitivity).toBe(0.75);
        vi.advanceTimersByTime(150);
        await setting;
    });

    it('clamps sensitivity into [0,1]', async () => {
        const below = setElasticSensitivity(-0.3);
        expect(preferencesStore.value?.elasticTransientSensitivity).toBe(0);
        const above = setElasticSensitivity(1.7);
        expect(preferencesStore.value?.elasticTransientSensitivity).toBe(1);
        vi.advanceTimersByTime(150);
        await Promise.all([below, above]);
    });

    it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
        'uses the default for nonfinite sensitivity %s',
        async (value) => {
            const setting = setElasticSensitivity(value);
            expect(preferencesStore.value?.elasticTransientSensitivity).toBe(0.5);
            vi.advanceTimersByTime(150);
            await setting;
        }
    );

    it('debounces detection by 150ms when a clip is open', async () => {
        elasticAudioStore.set({ ...defaultElasticAudioState, openClipId: 'clip-1' });
        const promise = setElasticSensitivity(0.5);
        expect(mocks.execute).not.toHaveBeenCalled();
        vi.advanceTimersByTime(149);
        expect(mocks.execute).not.toHaveBeenCalled();
        vi.advanceTimersByTime(10);
        await promise;
        expect(mocks.execute).toHaveBeenCalledTimes(1);
        expect(mocks.execute).toHaveBeenCalledWith(
            { type: 'detectTransients', payload: { clipId: 'clip-1', sensitivity: 0.5 } },
            expect.objectContaining({ signal: expect.any(AbortSignal), onCommitted: expect.any(Function) })
        );
    });

    it('collapses rapid calls into a single detection on the last value', async () => {
        elasticAudioStore.set({ ...defaultElasticAudioState, openClipId: 'clip-1' });
        const first = setElasticSensitivity(0.1);
        const second = setElasticSensitivity(0.2);
        const third = setElasticSensitivity(0.9);
        vi.advanceTimersByTime(200);
        await Promise.all([first, second, third]);
        expect(mocks.execute).toHaveBeenCalledTimes(1);
        expect(mocks.execute).toHaveBeenCalledWith(
            { type: 'detectTransients', payload: { clipId: 'clip-1', sensitivity: 0.9 } },
            expect.objectContaining({ signal: expect.any(AbortSignal), onCommitted: expect.any(Function) })
        );
    });

    it('sets redetectingClipId while pending and clears it after running detection', async () => {
        elasticAudioStore.set({ ...defaultElasticAudioState, openClipId: 'clip-1' });
        const promise = setElasticSensitivity(0.5);
        expect(elasticAudioStore.value?.redetectingClipId).toBe('clip-1');
        vi.advanceTimersByTime(200);
        await promise;
        expect(elasticAudioStore.value?.redetectingClipId).toBeNull();
    });

    it('skips detection if no clip is open', async () => {
        const promise = setElasticSensitivity(0.5);
        vi.advanceTimersByTime(200);
        await promise;
        expect(mocks.execute).not.toHaveBeenCalled();
    });

    it('targets the displayed selected audio without pinning the editor open', async () => {
        select('clip-1');
        const pending = setElasticSensitivity(0.82);
        await vi.advanceTimersByTimeAsync(150);
        await pending;
        expect(mocks.execute).toHaveBeenCalledExactlyOnceWith(
            { type: 'detectTransients', payload: { clipId: 'clip-1', sensitivity: 0.82 } },
            expect.objectContaining({ signal: expect.any(AbortSignal), onCommitted: expect.any(Function) })
        );
        expect(elasticAudioStore.value?.openClipId).toBeNull();
        expect(elasticAudioStore.value?.redetectingClipId).toBeNull();
    });

    it('keeps an explicitly opened audio target when an unrelated selection changes', async () => {
        elasticAudioStore.set({ ...defaultElasticAudioState, openClipId: 'clip-1' });
        select('clip-2');
        const pending = setElasticSensitivity(0.6);
        select(null);
        await vi.advanceTimersByTimeAsync(150);
        await pending;
        expect(mocks.execute).toHaveBeenCalledExactlyOnceWith(
            { type: 'detectTransients', payload: { clipId: 'clip-1', sensitivity: 0.6 } },
            expect.objectContaining({ signal: expect.any(AbortSignal), onCommitted: expect.any(Function) })
        );
    });

    it.each(['missing', 'midi', 'no-buffer'] as const)(
        'keeps %s targets preference-only without falling through',
        async (kind) => {
            select('clip-2');
            const opened = kind === 'missing' ? 'missing' : 'clip-1';
            elasticAudioStore.set({ ...defaultElasticAudioState, openClipId: opened });
            if (kind !== 'missing') {
                const state = trackStore.value;
                if (!state) {
                    throw new Error('Track fixture missing');
                }
                trackStore.set({
                    ...state,
                    tracks: state.tracks.map((track) => ({
                        ...track,
                        clips: track.clips.map((clip) => {
                            if (clip.id !== opened) {
                                return clip;
                            }
                            return { ...clip, type: kind === 'midi' ? 'midi' : 'audio', audioBufferId: undefined };
                        }),
                    })),
                });
            }
            const pending = setElasticSensitivity(0.7);
            await vi.advanceTimersByTimeAsync(150);
            await pending;
            expect(preferencesStore.value?.elasticTransientSensitivity).toBe(0.7);
            expect(mocks.execute).not.toHaveBeenCalled();
            expect(elasticAudioStore.value?.redetectingClipId).toBeNull();
        }
    );

    it('does not acquire a later selection from a preference-only gesture', async () => {
        const pending = setElasticSensitivity(0.82);
        select('clip-1');
        await vi.advanceTimersByTimeAsync(150);
        await pending;
        expect(mocks.execute).not.toHaveBeenCalled();
    });

    it('retires a selection ABA that occurs during the preference write', async () => {
        select('clip-1');
        const unsubscribe = preferencesStore.subscribe(() => {
            select('clip-2');
            select('clip-1');
        });
        const pending = setElasticSensitivity(0.8);
        unsubscribe();
        expect(elasticAudioStore.value?.redetectingClipId).toBeNull();
        await vi.advanceTimersByTimeAsync(150);
        await expect(pending).resolves.toBeUndefined();
        expect(mocks.execute).not.toHaveBeenCalled();
        const fresh = setElasticSensitivity(0.4);
        await vi.advanceTimersByTimeAsync(150);
        await fresh;
        expect(mocks.execute).toHaveBeenCalledExactlyOnceWith(
            { type: 'detectTransients', payload: { clipId: 'clip-1', sensitivity: 0.4 } },
            expect.objectContaining({ signal: expect.any(AbortSignal), onCommitted: expect.any(Function) })
        );
    });

    it.each(['selection', 'selection-ABA', 'editor-ABA', 'source', 'source-ABA', 'root'] as const)(
        'retires a pending %s owner and permits a fresh valid gesture',
        async (change) => {
            select('clip-1');
            const pending = setElasticSensitivity(0.8);
            const original = trackStore.value;
            if (!original) {
                throw new Error('Track fixture missing');
            }
            if (change === 'selection' || change === 'selection-ABA') {
                select('clip-2');
            }
            if (change === 'selection-ABA') {
                select('clip-1');
            }
            if (change === 'editor-ABA') {
                elasticAudioStore.set({ ...defaultElasticAudioState, openClipId: 'clip-1' });
                elasticAudioStore.set(defaultElasticAudioState);
            }
            if (change === 'source' || change === 'source-ABA') {
                trackStore.set({
                    ...original,
                    tracks: original.tracks.map((track) => ({
                        ...track,
                        clips: track.clips.map((clip) => ({ ...clip, audioBufferId: 'replacement' })),
                    })),
                });
                if (change === 'source-ABA') {
                    trackStore.set(original);
                }
            }
            if (change === 'root') {
                rootIdentity = 'replacement-root-with-same-project-and-clip-ids';
            }
            await vi.advanceTimersByTimeAsync(150);
            await pending;
            expect(mocks.execute).not.toHaveBeenCalled();
            expect(elasticAudioStore.value?.redetectingClipId).toBeNull();
            trackStore.set(original);
            select('clip-1');
            const fresh = setElasticSensitivity(0.4);
            await vi.advanceTimersByTimeAsync(150);
            await fresh;
            expect(mocks.execute).toHaveBeenCalledExactlyOnceWith(
                { type: 'detectTransients', payload: { clipId: 'clip-1', sensitivity: 0.4 } },
                expect.objectContaining({ signal: expect.any(AbortSignal), onCommitted: expect.any(Function) })
            );
        }
    );

    it('refuses a same-ID decoded buffer replacement', async () => {
        select('clip-1');
        const pending = setElasticSensitivity(0.8);
        buffer = makeBuffer();
        await vi.advanceTimersByTimeAsync(150);
        await pending;
        expect(mocks.execute).not.toHaveBeenCalled();
    });

    it('settles coalesced callers and releases each actual subscription once', async () => {
        const disposals: ReturnType<typeof vi.fn>[] = [];
        const record = (unsubscribe: () => void) => {
            const dispose = vi.fn(unsubscribe);
            disposals.push(dispose);
            return dispose;
        };
        const elasticSubscribe = elasticAudioStore.subscribe.bind(elasticAudioStore);
        const selectionSubscribe = clipSelectionStore.subscribe.bind(clipSelectionStore);
        const trackSubscribe = trackStore.subscribe.bind(trackStore);
        vi.spyOn(elasticAudioStore, 'subscribe').mockImplementation((callback) => record(elasticSubscribe(callback)));
        vi.spyOn(clipSelectionStore, 'subscribe').mockImplementation((callback) =>
            record(selectionSubscribe(callback))
        );
        vi.spyOn(trackStore, 'subscribe').mockImplementation((callback) => record(trackSubscribe(callback)));
        select('clip-1');
        const first = setElasticSensitivity(0.1);
        const second = setElasticSensitivity(0.9);
        expect(second).toBe(first);
        await vi.advanceTimersByTimeAsync(150);
        await Promise.all([first, second]);
        expect(disposals).toHaveLength(6);
        for (const dispose of disposals) {
            expect(dispose).toHaveBeenCalledTimes(1);
        }
        expect(vi.getTimerCount()).toBe(0);
    });

    it('reports an unconfigured root capture and settles without retaining the previous gesture', async () => {
        select('clip-1');
        const clearTimer = vi.spyOn(globalThis, 'clearTimeout');
        const unsubscribe = vi.fn();
        const originalSubscribe = elasticAudioStore.subscribe.bind(elasticAudioStore);
        vi.spyOn(elasticAudioStore, 'subscribe').mockImplementation((callback) => {
            const dispose = originalSubscribe(callback);
            return () => {
                unsubscribe();
                dispose();
            };
        });
        const first = setElasticSensitivity(0.1);
        setElasticSensitivityRootIdentityCapture(null);
        const second = setElasticSensitivity(0.9);
        expect(second).toBe(first);
        await expect(second).resolves.toBeUndefined();
        expect(elasticAudioStore.value?.redetectingClipId).toBeNull();
        expect(preferencesStore.value?.elasticTransientSensitivity).toBe(0.9);
        expect(mocks.execute).not.toHaveBeenCalled();
        expect(logger.error).toHaveBeenCalledWith(
            new Error('Elastic sensitivity root identity capture is not configured')
        );
        expect(mocks.notify).toHaveBeenCalledWith('Transient detection failed. Try again.', 'error');
        expect(unsubscribe).toHaveBeenCalledTimes(1);
        expect(clearTimer).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(150);
        expect(vi.getTimerCount()).toBe(0);
        expect(mocks.execute).not.toHaveBeenCalled();
        setElasticSensitivityRootIdentityCapture(() => rootIdentity);
        const fresh = setElasticSensitivity(0.4);
        expect(fresh).not.toBe(first);
        await vi.advanceTimersByTimeAsync(150);
        await fresh;
        expect(mocks.execute).toHaveBeenCalledExactlyOnceWith(
            { type: 'detectTransients', payload: { clipId: 'clip-1', sensitivity: 0.4 } },
            expect.objectContaining({ signal: expect.any(AbortSignal), onCommitted: expect.any(Function) })
        );
    });

    it('warns with the refusal reason, without an error notice or log, when the project refuses detection', async () => {
        select('clip-1');
        agentProjectRepairStateStore.set({
            audioGraphValid: false,
            detectedRevision: 'revision-1',
            inspectionAvailable: true,
            projectInvariantsValid: false,
            rawProjectRetained: true,
            repairCandidates: [],
            status: 'repair-required',
        });
        dispatchThroughKernel({ status: 'no-write' });
        const pending = setElasticSensitivity(0.8);
        await vi.advanceTimersByTimeAsync(150);
        await expect(pending).resolves.toBeUndefined();

        expect(mocks.notify).toHaveBeenCalledExactlyOnceWith(
            'Project repair is required before project actions can execute',
            'warning'
        );
        expect(logger.error).not.toHaveBeenCalled();
        expect(elasticAudioStore.value?.redetectingClipId).toBeNull();
    });

    it('adds no notice to a detector failure the Detect handler already showed', async () => {
        select('clip-1');
        const reason = "Transient detection can't finish: the analysis took too long. Try again.";
        dispatchThroughKernel({ status: 'conflict', reason });
        const pending = setElasticSensitivity(0.8);
        await vi.advanceTimersByTimeAsync(150);
        await expect(pending).resolves.toBeUndefined();

        expect(logger.error).toHaveBeenCalledWith(
            expect.objectContaining({ message: expect.stringContaining(reason) })
        );
        expect(mocks.notify).not.toHaveBeenCalled();
    });

    it('stays silent when a newer gesture aborts the in-flight run and the detector reports it cancelled', async () => {
        select('clip-1');
        const entered = Promise.withResolvers<void>();
        const firstRun = Promise.withResolvers<void>();
        dispatchThroughKernel(
            { status: 'conflict', reason: 'Transient detection was cancelled or its source changed' },
            async () => {
                entered.resolve();
                await firstRun.promise;
            }
        );
        const first = setElasticSensitivity(0.8);
        await vi.advanceTimersByTimeAsync(150);
        await entered.promise;

        const second = setElasticSensitivity(0.4);
        firstRun.resolve();
        await first;
        await vi.advanceTimersByTimeAsync(150);
        await second;

        expect(mocks.notify).not.toHaveBeenCalled();
        expect(logger.error).not.toHaveBeenCalled();
    });

    it('reports unexpected detection failure and settles without a rejected fire-and-forget promise', async () => {
        select('clip-1');
        const error = new Error('native detector failed');
        mocks.execute.mockImplementationOnce(() => {
            throw error;
        });
        const pending = setElasticSensitivity(0.8);
        await vi.advanceTimersByTimeAsync(150);
        await expect(pending).resolves.toBeUndefined();
        expect(logger.error).toHaveBeenCalledWith(error);
        expect(mocks.notify).toHaveBeenCalledExactlyOnceWith('Transient detection failed. Try again.', 'error');
        expect(elasticAudioStore.value?.redetectingClipId).toBeNull();
        const fresh = setElasticSensitivity(0.4);
        expect(elasticAudioStore.value?.redetectingClipId).toBe('clip-1');
        await vi.advanceTimersByTimeAsync(150);
        await fresh;
        expect(mocks.execute).toHaveBeenCalledTimes(2);
        expect(mocks.execute).toHaveBeenLastCalledWith(
            { type: 'detectTransients', payload: { clipId: 'clip-1', sensitivity: 0.4 } },
            expect.objectContaining({ signal: expect.any(AbortSignal), onCommitted: expect.any(Function) })
        );
        expect(mocks.notify).toHaveBeenCalledTimes(1);
        expect(elasticAudioStore.value?.redetectingClipId).toBeNull();
        expect(vi.getTimerCount()).toBe(0);
    });

    it.each(['current', 'aborted', 'stale', 'successor', 'failed'] as const)(
        'accepts only its exact successful unchanged completion: %s',
        async (outcome) => {
            select('clip-1');
            mocks.execute.mockImplementationOnce(async () => {
                // The real registered Detect takes one revision and owns one controller.
                transientDetectionLifecycle.cancel('clip-1');
                const controller = new AbortController();
                transientDetectionLifecycle.activate('clip-1', controller);
                expect(transientDetectionLifecycle.completeUnchanged('clip-1', controller)).toBe(true);
                if (outcome === 'aborted') {
                    controller.abort();
                }
                if (outcome === 'stale') {
                    transientDetectionLifecycle.cancel('clip-1');
                }
                if (outcome === 'successor') {
                    transientDetectionLifecycle.cancel('clip-1');
                    const successor = new AbortController();
                    transientDetectionLifecycle.activate('clip-1', successor);
                    expect(transientDetectionLifecycle.completeUnchanged('clip-1', successor)).toBe(true);
                }
                if (outcome === 'failed') {
                    throw new Error('unchanged completion failed before return');
                }
            });
            const request = setElasticSensitivity(0.8);
            await vi.advanceTimersByTimeAsync(150);
            await expect(request).resolves.toBeUndefined();
            expect(elasticAudioStore.value?.redetectingClipId).toBeNull();
            if (outcome === 'current' || outcome === 'stale' || outcome === 'successor') {
                expect(mocks.notify).not.toHaveBeenCalled();
            } else {
                expect(mocks.notify).toHaveBeenCalledExactlyOnceWith('Transient detection failed. Try again.', 'error');
            }
        }
    );

    it.each(['unstarted', 'started'] as const)(
        'rejects a current %s action without committed or unchanged acknowledgment',
        async (admission) => {
            select('clip-1');
            mocks.execute.mockImplementationOnce(async () => {
                if (admission === 'started') {
                    transientDetectionLifecycle.cancel('clip-1');
                }
            });
            const pending = setElasticSensitivity(0.8);
            await vi.advanceTimersByTimeAsync(150);
            await pending;
            expect(elasticAudioStore.value?.redetectingClipId).toBeNull();
            expect(mocks.notify).toHaveBeenCalledExactlyOnceWith('Transient detection failed. Try again.', 'error');
        }
    );

    it('awaits the actual async command and settles an error without detected success', async () => {
        select('clip-1');
        const command = Promise.withResolvers<void>();
        mocks.execute.mockReturnValueOnce(command.promise);
        let settled = false;
        const request = setElasticSensitivity(0.82).then(() => {
            settled = true;
        });
        await vi.advanceTimersByTimeAsync(150);
        expect(settled).toBe(false);
        expect(elasticAudioStore.value?.redetectingClipId).toBe('clip-1');
        const failure = new Error('Worker failed');
        command.reject(failure);
        await request;
        expect(logger.error).toHaveBeenCalledWith(failure);
        expect(elasticAudioStore.value?.redetectingClipId).toBeNull();
        const fresh = setElasticSensitivity(0.4);
        expect(elasticAudioStore.value?.redetectingClipId).toBe('clip-1');
        await vi.advanceTimersByTimeAsync(150);
        await fresh;
        expect(mocks.execute).toHaveBeenCalledTimes(2);
        expect(mocks.execute).toHaveBeenLastCalledWith(
            { type: 'detectTransients', payload: { clipId: 'clip-1', sensitivity: 0.4 } },
            expect.objectContaining({ signal: expect.any(AbortSignal), onCommitted: expect.any(Function) })
        );
        expect(mocks.notify).toHaveBeenCalledTimes(1);
        expect(elasticAudioStore.value?.redetectingClipId).toBeNull();
    });

    it.each(['selection-ABA', 'source-ABA', 'root'] as const)(
        'retires only its own in-flight request after %s without cancelling a same-clip successor',
        async (kind) => {
            select('clip-1');
            const first = Promise.withResolvers<void>();
            const entered = Promise.withResolvers<AbortSignal>();
            mocks.execute.mockImplementationOnce(async (_action, options) => {
                if (!options?.signal) {
                    throw new Error('Expected private abort signal');
                }
                entered.resolve(options.signal);
                await first.promise;
                if (!options.signal.aborted) {
                    options.onCommitted?.();
                }
            });
            const stale = setElasticSensitivity(0.8);
            await vi.advanceTimersByTimeAsync(150);
            const oldSignal = await entered.promise;
            if (kind === 'selection-ABA') {
                select('clip-2');
                select('clip-1');
            }
            if (kind === 'source-ABA') {
                const original = trackStore.value;
                if (!original) {
                    throw new Error('Expected source fixture');
                }
                trackStore.set({
                    ...original,
                    tracks: original.tracks.map((track) => ({
                        ...track,
                        clips: track.clips.map((clip) => ({ ...clip, audioBufferId: 'replacement' })),
                    })),
                });
                trackStore.set(original);
            }
            if (kind === 'root') {
                rootIdentity = 'in-flight-successor-root';
                const original = trackStore.value;
                if (!original) {
                    throw new Error('Expected root fixture');
                }
                trackStore.set({
                    ...original,
                    tracks: original.tracks.map((track) => ({ ...track, name: 'Successor' })),
                });
            }
            expect(oldSignal.aborted).toBe(true);
            const fresh = setElasticSensitivity(0.4);
            expect(elasticAudioStore.value?.redetectingClipId).toBe('clip-1');
            first.resolve();
            await stale;
            expect(elasticAudioStore.value?.redetectingClipId).toBe('clip-1');
            await vi.advanceTimersByTimeAsync(150);
            await fresh;
            const freshSignal = mocks.execute.mock.calls[1]?.[1]?.signal;
            expect(freshSignal?.aborted).toBe(false);
            expect(elasticAudioStore.value?.redetectingClipId).toBeNull();
            expect(vi.getTimerCount()).toBe(0);
        }
    );

    it('settles an external abort during debounce without starting or marking success', async () => {
        select('clip-1');
        const controller = new AbortController();
        const request = setElasticSensitivity(0.82, controller.signal);
        controller.abort();
        expect(elasticAudioStore.value?.redetectingClipId).toBeNull();
        await vi.advanceTimersByTimeAsync(150);
        await expect(request).resolves.toBeUndefined();
        expect(mocks.execute).not.toHaveBeenCalled();
        expect(elasticAudioStore.value?.redetectingClipId).toBeNull();
        expect(vi.getTimerCount()).toBe(0);
    });
});
