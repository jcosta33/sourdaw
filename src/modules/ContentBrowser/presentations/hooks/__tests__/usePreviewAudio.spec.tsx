import { renderHook, act, waitFor, cleanup } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach, afterEach, afterAll } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import * as barrelApi from '#/modules/AudioEngine/useCases';
import { auditionOutputStore } from '#/modules/ControlRoom/stores';
import { readSampleOutline } from '#/utils/sampleOutline';

import { previewImportedSample } from '../previewImportedSample';
import { usePreviewAudio } from '../usePreviewAudio';

const preset = vi.hoisted(() => ({
    render: vi.fn<(typeof import('../../../useCases/renderPresetPreview'))['renderPresetPreview']>(),
    notify: vi.fn(),
}));
vi.mock('../../../useCases/renderPresetPreview', () => ({ renderPresetPreview: preset.render }));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: preset.notify }));

const webAudio = vi.hoisted(() => {
    type Source = {
        buffer: AudioBuffer | null;
        playbackRate: { value: number };
        connect: ReturnType<typeof vi.fn>;
        disconnect: ReturnType<typeof vi.fn>;
        start: ReturnType<typeof vi.fn>;
        stop: ReturnType<typeof vi.fn>;
        onended: (() => void) | null;
    };
    function buffer(): AudioBuffer {
        const samples = new Float32Array(48_000).fill(0.1);
        return {
            sampleRate: 48_000,
            length: samples.length,
            duration: 1,
            numberOfChannels: 1,
            getChannelData: () => samples,
            copyFromChannel: (destination, _channel, offset = 0) =>
                destination.set(samples.subarray(offset, offset + destination.length)),
            copyToChannel: (source, _channel, offset = 0) => samples.set(source, offset),
        };
    }
    function nodes() {
        const gain = {
            gain: {
                value: 1,
                setValueAtTime: vi.fn(),
                setTargetAtTime: vi.fn(),
                cancelScheduledValues: vi.fn(),
                exponentialRampToValueAtTime: vi.fn(),
            },
            connect: vi.fn(),
            disconnect: vi.fn(),
        };
        const sources: Source[] = [];
        const makeSource = () => {
            const source: Source = {
                buffer: null,
                playbackRate: { value: 1 },
                connect: vi.fn(),
                disconnect: vi.fn(),
                start: vi.fn(),
                stop: vi.fn(),
                onended: null,
            };
            sources.push(source);
            return source;
        };
        const source = makeSource();
        const oscillator: {
            frequency: { value: number };
            type: string;
            connect: ReturnType<typeof vi.fn>;
            disconnect: ReturnType<typeof vi.fn>;
            start: ReturnType<typeof vi.fn>;
            stop: ReturnType<typeof vi.fn>;
            onended: (() => void) | null;
        } = {
            frequency: { value: 440 },
            type: 'sine',
            connect: vi.fn(),
            disconnect: vi.fn(),
            start: vi.fn(),
            stop: vi.fn(),
            onended: null,
        };
        const createBufferSource = vi.fn(() => makeSource()).mockImplementationOnce(() => source);
        return { gain, sources, source, oscillator, createBufferSource };
    }
    let current = nodes();
    const silentNode = () => ({ connect: vi.fn(), disconnect: vi.fn(), fftSize: 256, smoothingTimeConstant: 0.8 });
    const ctx = {
        state: 'running',
        sampleRate: 48_000,
        currentTime: 0,
        destination: { maxChannelCount: 2, channelCount: 2, channelInterpretation: 'speakers' },
        createAnalyser: silentNode,
        createChannelSplitter: silentNode,
        createChannelMerger: silentNode,
        resume: vi.fn().mockResolvedValue(undefined),
        close: vi.fn().mockResolvedValue(undefined),
        createBufferSource: current.createBufferSource,
        createOscillator: vi.fn(() => current.oscillator),
        createGain: vi.fn(() => current.gain),
        decodeAudioData: vi.fn<(bytes: ArrayBuffer) => Promise<AudioBuffer>>().mockImplementation(async () => buffer()),
    };
    let constructions = 0;
    vi.stubGlobal(
        'AudioContext',
        vi.fn(function () {
            constructions++;
            return ctx;
        })
    );
    return {
        ctx,
        buffer,
        constructions: () => constructions,
        freshNodes: () => {
            current = nodes();
            ctx.state = 'running';
            ctx.currentTime = 0;
            ctx.resume = vi.fn().mockResolvedValue(undefined);
            ctx.close = vi.fn().mockResolvedValue(undefined);
            ctx.decodeAudioData = vi
                .fn<(bytes: ArrayBuffer) => Promise<AudioBuffer>>()
                .mockImplementation(async () => buffer());
            ctx.createBufferSource = current.createBufferSource;
            ctx.createOscillator = vi.fn(() => current.oscillator);
            ctx.createGain = vi.fn(() => current.gain);
            return { ctx, ...current };
        },
    };
});

function previewBuffer(): AudioBuffer {
    return webAudio.buffer();
}

/** A reading begun now finishes only after every earlier one has had the turn it was waiting for. */
function readLaterOutline(): ReturnType<typeof readSampleOutline> {
    return readSampleOutline('later', previewBuffer(), new AbortController().signal);
}

// The engine every test drives, built once over the spec's stubbed AudioContext and registered per test.
const engineApi = { ...barrelApi, audioEngine: barrelApi.createAudioEngine() };
type Engine = typeof engineApi.audioEngine;
const fixture: { engine: Engine | null } = { engine: engineApi.audioEngine };
let mockContext: ReturnType<typeof webAudio.freshNodes>;

describe('usePreviewAudio', () => {
    beforeEach(() => {
        engineApi.registerAudioEngine(engineApi.audioEngine);
        vi.restoreAllMocks();
        auditionOutputStore.set('main');
        Object.assign(webAudio.ctx.destination, { maxChannelCount: 2 });
        engineApi.audioEngine.setCueNativeOwned(false);
        engineApi.audioEngine.refreshCueOutput();
        // Retire the actual ordinary/exclusive lifetime before fresh node evidence is installed.
        engineApi.audioEngine.resetGraph();
        engineApi.audioEngine.setAudioPreviewProgrammeSuppressed(false);
        vi.clearAllMocks();
        preset.render.mockReset();
        mockContext = webAudio.freshNodes();
        expect(engineApi.audioEngine.context).toBe(webAudio.ctx);
        expect(webAudio.constructions()).toBe(1);
    });

    afterEach(() => {
        act(() => cleanup());
        vi.restoreAllMocks();
    });

    afterAll(async () => {
        await act(async () => {
            await engineApi.audioEngine.dispose();
        });
        expect(webAudio.ctx.close).toHaveBeenCalledTimes(1);
        fixture.engine = null;
        vi.unstubAllGlobals();
    });

    it('refuses a Cue route without its engine admission before allocating a source', () => {
        const previewIntent = barrelApi.beginAudioPreviewIntent();
        const result = barrelApi.playAudioBufferPreview({
            buffer: previewBuffer(),
            intent: previewIntent,
            route: 'cue',
            onEnded: vi.fn(),
        });
        expect(result).toBeNull();
        expect(previewIntent.signal.aborted).toBe(true);
        expect(mockContext.ctx.createBufferSource).not.toHaveBeenCalled();
    });

    it('retires a pending Cue decode on native takeover and never starts it on Main', async () => {
        Object.assign(webAudio.ctx.destination, { maxChannelCount: 4 });
        engineApi.audioEngine.refreshCueOutput();
        auditionOutputStore.set('cue');
        const held = Promise.withResolvers<AudioBuffer>();
        mockContext.ctx.decodeAudioData.mockReturnValueOnce(held.promise);
        const { result } = renderHook(() => usePreviewAudio());
        let pending: Promise<void> | undefined;
        act(() => {
            const request = result.current.library.begin();
            if (!request) {
                throw new Error('Expected Cue admission');
            }
            pending = request.playFile('old', { arrayBuffer: async () => new ArrayBuffer(4) } as File);
        });
        await waitFor(() => expect(mockContext.ctx.decodeAudioData).toHaveBeenCalledTimes(1));
        act(() => engineApi.audioEngine.setCueNativeOwned(true));
        await act(async () => {
            held.resolve(previewBuffer());
            await pending;
        });
        expect(mockContext.source.start).not.toHaveBeenCalled();
        expect(result.current.playingId).toBeNull();
        expect(engineApi.audioEngine.getCueAvailability()).toBe('native');
    });

    it('reports an imported audition when Cue is unavailable', () => {
        auditionOutputStore.set('cue');
        engineApi.audioEngine.setCueNativeOwned(true);
        const { result } = renderHook(() => usePreviewAudio());
        act(() => {
            previewImportedSample('imported:123', 'Kick', result.current);
        });
        expect(preset.notify).toHaveBeenCalledWith('Could not preview "Kick" from your imported library.', 'warning');
        expect(preset.notify).toHaveBeenCalledTimes(1);
    });

    it('does not report a Cue refusal superseded during admission', () => {
        auditionOutputStore.set('cue');
        const { result } = renderHook(() => usePreviewAudio());
        vi.spyOn(engineApi.audioEngine, 'admitCuePreview').mockImplementationOnce(() => {
            result.current.play('new', previewBuffer());
            return false;
        });
        act(() => {
            previewImportedSample('imported:123', 'Kick', result.current);
        });
        expect(preset.notify).not.toHaveBeenCalled();
        expect(result.current.playingId).toBe('new');
    });

    it('stops an active Cue preview when the selected pair changes', () => {
        Object.assign(webAudio.ctx.destination, { maxChannelCount: 4 });
        engineApi.audioEngine.refreshCueOutput();
        auditionOutputStore.set('cue');
        const { result } = renderHook(() => usePreviewAudio());
        act(() => {
            const request = result.current.library.begin();
            if (!request) {
                throw new Error('Expected Cue admission');
            }
            request.play('cue', previewBuffer());
        });
        expect(result.current.playingId).toBe('cue');
        act(() => auditionOutputStore.set('main'));
        expect(mockContext.source.stop).toHaveBeenCalledTimes(1);
        expect(result.current.playingId).toBeNull();
    });

    it('keeps a non-Library preview playing across pair and eligibility changes until another gesture', () => {
        Object.assign(webAudio.ctx.destination, { maxChannelCount: 4 });
        engineApi.audioEngine.refreshCueOutput();
        expect(engineApi.audioEngine.getCueAvailability()).toBe('available');
        const { result } = renderHook(() => usePreviewAudio());
        act(() => result.current.play('other', previewBuffer()));
        expect(result.current.playingId).toBe('other');
        expect(mockContext.source.stop).not.toHaveBeenCalled();
        act(() => auditionOutputStore.set('cue'));
        act(() => engineApi.audioEngine.setCueNativeOwned(true));
        expect(engineApi.audioEngine.getCueAvailability()).toBe('native');
        expect(result.current.playingId).toBe('other');
        expect(mockContext.source.stop).not.toHaveBeenCalled();
        act(() => auditionOutputStore.set('main'));
        act(() => {
            const request = result.current.library.begin();
            if (!request) {
                throw new Error('Expected Main admission');
            }
            request.play('library', previewBuffer());
        });
        expect(mockContext.source.stop).toHaveBeenCalledTimes(1);
        expect(mockContext.sources[1]?.start).toHaveBeenCalledTimes(1);
        expect(result.current.playingId).toBe('library');
    });

    it('uses the selected Library level without changing the generic preview default', () => {
        const { result } = renderHook(() => usePreviewAudio());
        expect(result.current.library.gain).toBe(0.7);
        act(() => result.current.library.setGain(0.25));
        act(() => {
            const request = result.current.library.begin();
            if (!request) {
                throw new Error('Expected Library admission');
            }
            request.play('library', previewBuffer());
        });
        expect(mockContext.gain.gain.value).toBe(0.25);
        act(() => result.current.play('other', previewBuffer()));
        expect(mockContext.gain.gain.value).toBe(0.7);
    });

    it('takes the latest Library gain after decode and ignores changes after Stop or another owner', async () => {
        const held = Promise.withResolvers<AudioBuffer>();
        mockContext.ctx.decodeAudioData.mockReturnValueOnce(held.promise);
        const { result } = renderHook(() => usePreviewAudio());
        const file = { arrayBuffer: async () => new ArrayBuffer(4) } as File;
        let pending!: Promise<void>;
        act(() => {
            const request = result.current.library.begin();
            if (!request) {
                throw new Error('Expected Library admission');
            }
            pending = request.playFile('library', file);
        });
        await waitFor(() => expect(mockContext.ctx.decodeAudioData).toHaveBeenCalledTimes(1));
        act(() => result.current.library.setGain(0));
        await act(async () => {
            held.resolve(previewBuffer());
            await pending;
        });
        expect(mockContext.gain.gain.value).toBe(0);
        act(() => result.current.library.setGain(0.4));
        expect(mockContext.gain.gain.setTargetAtTime).toHaveBeenCalledWith(0.4, 0, 0.005);
        act(() => result.current.stop());
        mockContext.gain.gain.setTargetAtTime.mockClear();
        act(() => result.current.library.setGain(0.8));
        expect(mockContext.gain.gain.setTargetAtTime).not.toHaveBeenCalled();
        act(() => result.current.play('other', previewBuffer()));
        act(() => result.current.library.setGain(0.2));
        expect(mockContext.gain.gain.setTargetAtTime).not.toHaveBeenCalled();
        expect(mockContext.gain.gain.value).toBe(0.7);
    });

    it('updates future Sync admission exactly before its first segment and smooths changes during playback', async () => {
        const { result } = renderHook(() => usePreviewAudio());
        const schedule = () => ({
            segments: [{ startTime: 4, endTime: 5, sourceOffset: 0, playbackRate: 1 }] as const,
            dispose: vi.fn(),
        });
        await act(async () => {
            const request = result.current.library.begin();
            if (!request) {
                throw new Error('Expected Library admission');
            }
            request.play('library', previewBuffer(), schedule);
        });
        expect(mockContext.source.start).toHaveBeenCalledWith(4, 0);
        act(() => result.current.library.setGain(0));
        expect(mockContext.gain.gain.setValueAtTime).toHaveBeenCalledWith(0, 0);
        expect(mockContext.gain.gain.setTargetAtTime).not.toHaveBeenCalled();
        mockContext.ctx.currentTime = 4.2;
        act(() => result.current.library.setGain(0.8));
        expect(mockContext.gain.gain.cancelScheduledValues).toHaveBeenLastCalledWith(4.2);
        expect(mockContext.gain.gain.setTargetAtTime).toHaveBeenCalledWith(0.8, 4.2, 0.005);
        expect(mockContext.gain.gain.setValueAtTime).toHaveBeenLastCalledWith(0.8, 4.25);
        expect(mockContext.source.start).toHaveBeenCalledTimes(1);
    });

    it("keeps the decoded audio's shape for the Library, and reports a position only while sounding", async () => {
        const { result } = renderHook(() => usePreviewAudio());
        const file = { arrayBuffer: () => Promise.resolve(new ArrayBuffer(4)) } as File;
        const shape = { id: 'library', durationSec: 1, peaks: Array.from({ length: 200 }, () => Math.fround(0.1)) };
        expect(result.current.library.auditioned).toBeNull();
        await act(async () => {
            await result.current.library.begin()?.playFile('library', file);
        });
        await waitFor(() => expect(result.current.library.auditioned).toEqual(shape));
        mockContext.ctx.currentTime = 0.25;
        expect(result.current.library.playheadSeconds()).toBeCloseTo(0.25);
        act(() => result.current.library.stop());
        expect(result.current.library.playheadSeconds()).toBeNull();
        expect(result.current.library.auditioned).toEqual(shape);
    });

    it('reads the shape of an audition that played to its end before the reading did', async () => {
        const { result } = renderHook(() => usePreviewAudio());

        act(() => result.current.library.begin()?.play('short', previewBuffer()));
        act(() => mockContext.source.onended?.());

        await waitFor(() => expect(result.current.library.auditioned?.id).toBe('short'));
    });

    it('finishes reading the shape of an audition that is stopped before the reading ends', async () => {
        const { result } = renderHook(() => usePreviewAudio());

        act(() => result.current.library.begin()?.play('stopped', previewBuffer()));
        act(() => result.current.library.stop());

        await waitFor(() => expect(result.current.library.auditioned?.id).toBe('stopped'));
    });

    it.each<[string, (preview: ReturnType<typeof usePreviewAudio>) => void]>([
        ['a tab switch', (preview) => preview.stop()],
        [
            'a tab switch after a stop',
            (preview) => {
                preview.library.stop();
                preview.stop();
            },
        ],
        ['an engine reset, as on a project switch', () => engineApi.audioEngine.resetGraph()],
        [
            'an engine reset after a stop',
            (preview) => {
                preview.library.stop();
                engineApi.audioEngine.resetGraph();
            },
        ],
        ['a newer audition that has not sounded yet', (preview) => preview.library.begin()],
    ])('lets go of audio it has not read yet on %s', async (_cause, takeAway) => {
        const { result } = renderHook(() => usePreviewAudio());
        act(() => result.current.library.begin()?.play('gone', previewBuffer()));

        act(() => takeAway(result.current));
        const later = await act(readLaterOutline);

        expect(later?.id).toBe('later');
        expect(result.current.library.auditioned).toBeNull();
    });

    it('reads no more of audio it had not read when the sidebar unmounts', async () => {
        const buffer = previewBuffer();
        const columnReads = vi.spyOn(buffer.getChannelData(0), 'subarray');
        const { result, unmount } = renderHook(() => usePreviewAudio());
        act(() => result.current.library.begin()?.play('gone', buffer));
        act(() => result.current.library.stop());

        unmount();
        const later = await act(readLaterOutline);

        expect(later?.id).toBe('later');
        expect(columnReads).not.toHaveBeenCalled();
    });

    it('keeps the shape of the newest audition only, even after the one before played out', async () => {
        const published: (string | undefined)[] = [];
        const { result } = renderHook(() => {
            const preview = usePreviewAudio();
            published.push(preview.library.auditioned?.id);
            return preview;
        });
        act(() => result.current.library.begin()?.play('first', previewBuffer()));
        act(() => mockContext.source.onended?.());

        act(() => result.current.library.begin()?.play('second', previewBuffer()));

        await waitFor(() => expect(result.current.library.auditioned?.id).toBe('second'));
        expect(published).not.toContain('first');
    });

    it('does not start a stopped pending Library decode', async () => {
        const held = Promise.withResolvers<AudioBuffer>();
        mockContext.ctx.decodeAudioData.mockReturnValueOnce(held.promise);
        const { result } = renderHook(() => usePreviewAudio());
        const file = { arrayBuffer: async () => new ArrayBuffer(4) } as File;
        let pending!: Promise<void>;
        act(() => {
            const request = result.current.library.begin();
            if (!request) {
                throw new Error('Expected Library admission');
            }
            pending = request.playFile('old', file);
        });
        await waitFor(() => expect(mockContext.ctx.decodeAudioData).toHaveBeenCalledTimes(1));
        act(() => result.current.library.stop());
        act(() => result.current.library.setGain(0.2));
        await act(async () => {
            held.resolve(previewBuffer());
            await pending;
        });
        expect(mockContext.source.start).not.toHaveBeenCalled();
        expect(mockContext.ctx.createBufferSource).not.toHaveBeenCalled();
    });

    it('validates preview gain and retires the setter with its engine intent', () => {
        const preview = barrelApi.playAudioBufferPreview({ buffer: previewBuffer(), gain: 0.7, onEnded: vi.fn() });
        if (!preview) {
            throw new Error('Expected admitted preview');
        }
        expect(() => preview.setGain(Number.NaN)).toThrow(RangeError);
        expect(() => preview.setGain(-0.1)).toThrow(RangeError);
        expect(() => preview.setGain(1.1)).toThrow(RangeError);
        preview.setGain(0);
        expect(mockContext.gain.gain.setValueAtTime).toHaveBeenLastCalledWith(0, 0.05);
        engineApi.audioEngine.beginExclusiveAudioPreviewIntent();
        mockContext.gain.gain.setTargetAtTime.mockClear();
        preview.setGain(1);
        expect(mockContext.gain.gain.setTargetAtTime).not.toHaveBeenCalled();
    });

    it('retires stale exclusive ownership through real resetGraph while retaining the same context', () => {
        const engine = engineApi.audioEngine;
        const exclusive = engine.beginExclusiveAudioPreviewIntent();
        expect(exclusive.isCurrent()).toBe(true);
        engine.resetGraph();
        engine.setAudioPreviewProgrammeSuppressed(false);
        expect(exclusive.signal.aborted).toBe(true);
        expect(exclusive.isCurrent()).toBe(false);
        expect(engine.context).toBe(webAudio.ctx);
        expect(webAudio.constructions()).toBe(1);
        const fresh = engine.beginAudioPreviewIntent();
        expect(fresh.isCurrent()).toBe(true);
        expect(fresh.ready).toBeUndefined();
        fresh.release();
    });

    const unmountedPreview = Symbol('unmounted preview');

    it.each([
        { cancel: 'stop', expectedPlayingId: null },
        { cancel: 'supersede', expectedPlayingId: 'other sample' },
        { cancel: 'unmount', expectedPlayingId: unmountedPreview },
    ] as const)(
        'schedules each synced segment at its declared frame and cancels it on $cancel before launch',
        async ({ cancel, expectedPlayingId }) => {
            const { ctx, gain, sources } = mockContext;
            const sampleRate = ctx.sampleRate;
            const startFrame = 115_203;
            const stepFrame = startFrame + 115_200;
            const endFrame = stepFrame + 96_000;
            const dispose = vi.fn();
            const schedule = vi.fn<NonNullable<Parameters<typeof engineApi.playAudioBufferPreview>[0]['schedule']>>(
                () => ({
                    segments: [
                        {
                            startTime: startFrame / sampleRate,
                            endTime: stepFrame / sampleRate,
                            sourceOffset: 0,
                            playbackRate: 5 / 6,
                        },
                        {
                            startTime: stepFrame / sampleRate,
                            endTime: endFrame / sampleRate,
                            sourceOffset: 2,
                            playbackRate: 1,
                        },
                    ],
                    dispose,
                })
            );
            const buffer = previewBuffer();
            const { result, unmount } = renderHook(() => usePreviewAudio());
            await act(async () => result.current.play('sync', buffer, schedule));
            const [first, second] = sources;
            expect(result.current.playingId).toBe('sync');
            expect(first?.buffer).toBe(buffer);
            expect(second?.buffer).toBe(buffer);
            expect(first?.playbackRate.value).toBe(5 / 6);
            expect(second?.playbackRate.value).toBe(1);
            expect(first?.start).toHaveBeenCalledExactlyOnceWith(startFrame / sampleRate, 0);
            expect(second?.start).toHaveBeenCalledExactlyOnceWith(stepFrame / sampleRate, 2);
            expect(first?.stop).toHaveBeenCalledExactlyOnceWith(stepFrame / sampleRate);
            expect(second?.stop).toHaveBeenCalledExactlyOnceWith(endFrame / sampleRate);
            expect(gain.gain.value).toBe(0.7);
            expect(gain.connect).toHaveBeenCalledWith(engineApi.audioEngine.auditionMainOutput);

            act(() => {
                if (cancel === 'supersede') {
                    result.current.play('other sample', previewBuffer());
                } else if (cancel === 'unmount') {
                    unmount();
                } else {
                    result.current.stop();
                }
            });

            expect(first?.stop).toHaveBeenLastCalledWith();
            expect(second?.stop).toHaveBeenLastCalledWith();
            expect(first?.disconnect).toHaveBeenCalledOnce();
            expect(second?.disconnect).toHaveBeenCalledOnce();
            expect(dispose).toHaveBeenCalledOnce();
            const replacementStarts = sources.slice(2).map(({ start }) => start.mock.calls);
            expect(replacementStarts).toEqual(cancel === 'supersede' ? [[[]]] : []);
            const observedPlayingId = cancel === 'unmount' ? unmountedPreview : result.current.playingId;
            expect(observedPlayingId).toBe(expectedPlayingId);
        }
    );

    it('keeps a synced audition active until the final tempo segment ends', async () => {
        const { ctx, gain, sources } = mockContext;
        const startTime = 115_203 / ctx.sampleRate;
        const stepTime = (115_203 + 28_800) / ctx.sampleRate;
        const endTime = (115_203 + 28_800 + 24_000) / ctx.sampleRate;
        const dispose = vi.fn();
        const { result } = renderHook(() => usePreviewAudio());

        await act(async () =>
            result.current.play('sync', previewBuffer(), () => ({
                segments: [
                    { startTime, endTime: stepTime, sourceOffset: 0, playbackRate: 5 / 6 },
                    { startTime: stepTime, endTime, sourceOffset: 0.5, playbackRate: 1 },
                ],
                dispose,
            }))
        );
        const [first, final] = sources;
        if (!first || !final) {
            throw new Error('Expected both tempo segments to be scheduled');
        }
        expect(result.current.playingId).toBe('sync');

        act(() => {
            ctx.currentTime = stepTime;
            first.onended?.();
        });

        expect(result.current.playingId).toBe('sync');
        expect(dispose).not.toHaveBeenCalled();
        expect(first.disconnect).not.toHaveBeenCalled();
        expect(final.disconnect).not.toHaveBeenCalled();
        expect(gain.disconnect).not.toHaveBeenCalled();

        const onFinalEnded = final.onended;
        if (onFinalEnded === null) {
            throw new Error('Expected the final segment to own preview completion');
        }
        act(() => {
            ctx.currentTime = endTime;
            onFinalEnded();
        });

        expect(result.current.playingId).toBeNull();
        expect(dispose).toHaveBeenCalledOnce();
        expect(first.disconnect).toHaveBeenCalledOnce();
        expect(final.disconnect).toHaveBeenCalledOnce();
        expect(gain.disconnect).toHaveBeenCalledOnce();
    });

    it.each(['refuse', 'cancel'] as const)(
        'returns no playback when the synchronous schedule chooses to %s',
        (outcome) => {
            const { source } = mockContext;
            const dispose = vi.fn();
            const onEnded = vi.fn();
            const playback = barrelApi.playAudioBufferPreview({
                buffer: previewBuffer(),
                onEnded,
                schedule: ({ stop }) => {
                    if (outcome === 'refuse') {
                        return null;
                    }
                    stop();
                    return {
                        segments: [{ startTime: 1, endTime: 2, sourceOffset: 0, playbackRate: 1 }],
                        dispose,
                    };
                },
            });

            expect(playback).toBeNull();
            expect(source.start).not.toHaveBeenCalled();
            expect(source.disconnect).toHaveBeenCalledOnce();
            expect(onEnded).toHaveBeenCalledOnce();
            expect(dispose).toHaveBeenCalledTimes(outcome === 'cancel' ? 1 : 0);
        }
    );

    it('retires all sources when programming a stop fails after the first source starts', () => {
        const { source, sources } = mockContext;
        const dispose = vi.fn();
        const onEnded = vi.fn();
        const error = new Error('Could not program the stop time');
        source.stop.mockImplementationOnce(() => {
            throw error;
        });

        expect(() =>
            barrelApi.playAudioBufferPreview({
                buffer: previewBuffer(),
                onEnded,
                schedule: () => ({
                    segments: [
                        { startTime: 1, endTime: 2, sourceOffset: 0, playbackRate: 1 },
                        { startTime: 2, endTime: 3, sourceOffset: 1, playbackRate: 1 },
                    ],
                    dispose,
                }),
            })
        ).toThrow(error);
        expect(source.start).toHaveBeenCalledExactlyOnceWith(1, 0);
        expect(source.stop).toHaveBeenNthCalledWith(1, 2);
        expect(source.stop).toHaveBeenNthCalledWith(2);
        expect(source.disconnect).toHaveBeenCalledOnce();
        expect(sources[1]?.start).not.toHaveBeenCalled();
        expect(sources[1]?.disconnect).toHaveBeenCalledOnce();
        expect(dispose).toHaveBeenCalledOnce();
        expect(onEnded).not.toHaveBeenCalled();
    });

    it('leaves the clock untouched when a newer audition wins during synced file decoding', async () => {
        const { ctx, sources } = mockContext;
        const decode = Promise.withResolvers<AudioBuffer>();
        ctx.decodeAudioData.mockReturnValueOnce(decode.promise);
        const file = new File(['pending bytes'], 'loop.wav');
        const schedule = vi.fn(() => null);
        const { result } = renderHook(() => usePreviewAudio());
        let pending: Promise<void> | undefined;
        act(() => {
            pending = result.current.playFile('sync', file, schedule);
        });
        await waitFor(() => expect(ctx.decodeAudioData).toHaveBeenCalledOnce());
        const newSample = previewBuffer();
        act(() => result.current.play('raw', newSample));
        await act(async () => {
            decode.resolve(previewBuffer());
            await pending;
        });
        expect(schedule).not.toHaveBeenCalled();
        expect(sources).toHaveLength(1);
        expect(sources[0]?.buffer).toBe(newSample);
        expect(result.current.playingId).toBe('raw');
    });

    it('returns a PreviewHandle with playingId null initially', async () => {
        const { result } = renderHook(() => usePreviewAudio());
        expect(result.current.playingId).toBeNull();
        expect(typeof result.current.play).toBe('function');
        expect(typeof result.current.stop).toBe('function');
        expect(typeof result.current.playTone).toBe('function');
    });

    it('sets playingId when playing a buffer', async () => {
        const { source } = mockContext;
        const { result } = renderHook(() => usePreviewAudio());
        const buffer = { duration: 1 } as AudioBuffer;
        act(() => {
            result.current.play('sample-1', buffer);
        });
        expect(result.current.playingId).toBe('sample-1');
        expect(source.buffer).toBe(buffer);
    });

    it('clears playingId on stop', async () => {
        const { result } = renderHook(() => usePreviewAudio());
        act(() => {
            result.current.play('sample-1', {} as AudioBuffer);
        });
        expect(result.current.playingId).toBe('sample-1');
        act(() => {
            result.current.stop();
        });
        expect(result.current.playingId).toBeNull();
    });

    it('resumes the context if it is suspended', async () => {
        const { ctx } = mockContext;
        ctx.state = 'suspended';
        const { result } = renderHook(() => usePreviewAudio());
        act(() => {
            result.current.play('sample-1', {} as AudioBuffer);
        });
        expect(ctx.resume).toHaveBeenCalled();
    });

    it('plays a tone via oscillator', async () => {
        const { ctx, oscillator } = mockContext;
        const { result } = renderHook(() => usePreviewAudio());
        act(() => {
            result.current.playTone('tone-1', 440, 0.5);
        });
        expect(result.current.playingId).toBe('tone-1');
        expect(ctx.createOscillator).toHaveBeenCalled();
        expect(oscillator.frequency.value).toBe(440);
        expect(oscillator.start).toHaveBeenCalled();
    });

    it('stops the previous source when playing a new one', async () => {
        const { source } = mockContext;
        const { result } = renderHook(() => usePreviewAudio());
        act(() => {
            result.current.play('sample-1', {} as AudioBuffer);
        });
        const firstSource = source;
        act(() => {
            result.current.play('sample-2', {} as AudioBuffer);
        });
        expect(firstSource.stop).toHaveBeenCalled();
        expect(firstSource.disconnect).toHaveBeenCalled();
    });

    it('does not start audio source if stop() is called while decode is in-flight', async () => {
        const { ctx, source } = mockContext;
        let resolveDecode!: (buffer: AudioBuffer) => void;
        ctx.decodeAudioData = vi.fn(
            () =>
                new Promise<AudioBuffer>((resolve) => {
                    resolveDecode = resolve;
                })
        );

        const { result } = renderHook(() => usePreviewAudio());
        const fakeFile = {
            arrayBuffer: vi.fn(() => Promise.resolve(new ArrayBuffer(8))),
        } as unknown as File;

        const playPromise = result.current.playFile('sample1', fakeFile);
        await waitFor(() => expect(ctx.decodeAudioData).toHaveBeenCalledTimes(1));

        // Call stop while decode is pending
        act(() => {
            result.current.stop();
        });

        // Resolve decode
        await act(async () => {
            resolveDecode({} as AudioBuffer);
            await playPromise;
        });

        // Verify source was not started and playingId is null
        expect(result.current.playingId).toBeNull();
        expect(source.start).not.toHaveBeenCalled();
        expect(ctx.createBufferSource).not.toHaveBeenCalled();
    });

    it('does not start audio source if unmounted while decode is in-flight', async () => {
        const { ctx, source } = mockContext;
        let resolveDecode!: (buffer: AudioBuffer) => void;
        ctx.decodeAudioData = vi.fn(
            () =>
                new Promise<AudioBuffer>((resolve) => {
                    resolveDecode = resolve;
                })
        );

        const { result, unmount } = renderHook(() => usePreviewAudio());
        const fakeFile = {
            arrayBuffer: vi.fn(() => Promise.resolve(new ArrayBuffer(8))),
        } as unknown as File;

        const playPromise = result.current.playFile('sample1', fakeFile);
        await waitFor(() => expect(ctx.decodeAudioData).toHaveBeenCalledTimes(1));

        // Unmount while decode is pending
        unmount();

        // Resolve decode
        await act(async () => {
            resolveDecode({} as AudioBuffer);
            await playPromise;
        });

        expect(source.start).not.toHaveBeenCalled();
        expect(ctx.createBufferSource).not.toHaveBeenCalled();
    });

    it('plays only the latest audition under reversed decode completion order', async () => {
        const { ctx, source } = mockContext;
        let resolveDecode1!: (buffer: AudioBuffer) => void;
        let resolveDecode2!: (buffer: AudioBuffer) => void;

        ctx.decodeAudioData = vi
            .fn()
            .mockImplementationOnce(
                () =>
                    new Promise<AudioBuffer>((resolve) => {
                        resolveDecode1 = resolve;
                    })
            )
            .mockImplementationOnce(
                () =>
                    new Promise<AudioBuffer>((resolve) => {
                        resolveDecode2 = resolve;
                    })
            );

        const { result } = renderHook(() => usePreviewAudio());
        const fakeFile1 = {
            arrayBuffer: vi.fn(() => Promise.resolve(new ArrayBuffer(8))),
        } as unknown as File;
        const fakeFile2 = {
            arrayBuffer: vi.fn(() => Promise.resolve(new ArrayBuffer(8))),
        } as unknown as File;

        const playPromise1 = result.current.playFile('s1', fakeFile1);
        await waitFor(() => expect(ctx.decodeAudioData).toHaveBeenCalledTimes(1));

        const playPromise2 = result.current.playFile('s2', fakeFile2);
        await waitFor(() => expect(ctx.decodeAudioData).toHaveBeenCalledTimes(2));

        // Resolve decode 2 first
        const buffer2 = { id: 'buf2' } as unknown as AudioBuffer;
        await act(async () => {
            resolveDecode2(buffer2);
            await playPromise2;
        });

        expect(result.current.playingId).toBe('s2');
        expect(source.start).toHaveBeenCalledTimes(1);
        expect(ctx.createBufferSource).toHaveBeenCalledTimes(1);

        // Resolve decode 1 second
        const buffer1 = { id: 'buf1' } as unknown as AudioBuffer;
        await act(async () => {
            resolveDecode1(buffer1);
            await playPromise1;
        });

        // Must still be s2, decode 1 did not start a new source or change playingId
        expect(result.current.playingId).toBe('s2');
        expect(source.start).toHaveBeenCalledTimes(1);
        expect(ctx.createBufferSource).toHaveBeenCalledTimes(1);
    });
    it('an older decoded file cannot acquire sound over a newer exclusive gesture', async () => {
        const { ctx } = mockContext;
        const decode = Promise.withResolvers<AudioBuffer>();
        ctx.decodeAudioData.mockReturnValueOnce(decode.promise);
        const { result } = renderHook(() => usePreviewAudio());
        const file = { arrayBuffer: async () => new ArrayBuffer(8) } as unknown as File;
        const pending = result.current.playFile('old-file', file);
        await waitFor(() => expect(ctx.decodeAudioData).toHaveBeenCalledTimes(1));
        let exclusive: ReturnType<Engine['beginExclusiveAudioPreviewIntent']> | undefined;
        act(() => {
            exclusive = fixture.engine?.beginExclusiveAudioPreviewIntent();
        });
        await act(async () => {
            decode.resolve({} as AudioBuffer);
            await pending;
        });
        expect(exclusive?.isCurrent()).toBe(true);
        expect(ctx.createBufferSource).not.toHaveBeenCalled();
        expect(result.current.playingId).toBeNull();
    });

    it('natural tone completion clears the playing identity without a second source stop', async () => {
        const { oscillator } = mockContext;
        const { result } = renderHook(() => usePreviewAudio());
        act(() => result.current.playTone('tone', 440, 0.5));
        expect(oscillator.stop).toHaveBeenCalledTimes(1);
        act(() => oscillator.onended?.());
        expect(result.current.playingId).toBeNull();
        expect(oscillator.stop).toHaveBeenCalledTimes(1);
    });

    it('exposes Stop while a preset is preparing and cannot start or notify after Stop', async () => {
        const { ctx } = mockContext;
        const held = Promise.withResolvers<Awaited<ReturnType<typeof preset.render>>>();
        preset.render.mockReturnValueOnce(held.promise);
        const { result } = renderHook(() => usePreviewAudio());
        act(() => result.current.play('acid', { kind: 'preset', presetId: 'factory-bass-acid' }));
        expect(result.current.playingId).toBe('acid');
        await waitFor(() => expect(preset.render).toHaveBeenCalledTimes(1));
        expect(preset.render.mock.calls[0]?.[0]).toMatchObject({ presetId: 'factory-bass-acid', sampleRate: 48_000 });
        act(() => result.current.stop());
        expect(preset.render.mock.calls[0]?.[0].signal.aborted).toBe(true);
        await act(async () => {
            held.resolve({ buffer: previewBuffer(), isCurrent: () => true });
            await held.promise;
        });
        expect(result.current.playingId).toBeNull();
        expect(ctx.createBufferSource).not.toHaveBeenCalled();
        expect(preset.notify).not.toHaveBeenCalled();
    });

    it('keeps only the newer preset under reversed preparation completion', async () => {
        const { ctx, source } = mockContext;
        const a = Promise.withResolvers<Awaited<ReturnType<typeof preset.render>>>();
        const b = Promise.withResolvers<Awaited<ReturnType<typeof preset.render>>>();
        preset.render.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
        const { result } = renderHook(() => usePreviewAudio());
        act(() => result.current.play('a', { kind: 'preset', presetId: 'a' }));
        await waitFor(() => expect(preset.render).toHaveBeenCalledTimes(1));
        act(() => result.current.play('b', { kind: 'preset', presetId: 'b' }));
        await waitFor(() => expect(preset.render).toHaveBeenCalledTimes(2));
        const latest = previewBuffer();
        await act(async () => {
            b.resolve({ buffer: latest, isCurrent: () => true });
            await b.promise;
        });
        expect(source.buffer).toBe(latest);
        expect(source.start).toHaveBeenCalledTimes(1);
        await act(async () => {
            a.resolve({ buffer: previewBuffer(), isCurrent: () => true });
            await a.promise;
        });
        expect(result.current.playingId).toBe('b');
        expect(ctx.createBufferSource).toHaveBeenCalledTimes(1);
        expect(preset.notify).not.toHaveBeenCalled();
    });

    it('does not finish preset preparation after unmount', async () => {
        const { ctx } = mockContext;
        const held = Promise.withResolvers<Awaited<ReturnType<typeof preset.render>>>();
        preset.render.mockReturnValueOnce(held.promise);
        const { result, unmount } = renderHook(() => usePreviewAudio());
        act(() => result.current.play('a', { kind: 'preset', presetId: 'a' }));
        await waitFor(() => expect(preset.render).toHaveBeenCalledTimes(1));
        unmount();
        await act(async () => {
            held.resolve({ buffer: previewBuffer(), isCurrent: () => true });
            await held.promise;
        });
        expect(preset.render.mock.calls[0]?.[0].signal.aborted).toBe(true);
        expect(ctx.createBufferSource).not.toHaveBeenCalled();
        expect(preset.notify).not.toHaveBeenCalled();
    });

    it('captures original ownership before context resume and retires before rendering when stopped', async () => {
        const { ctx } = mockContext;
        ctx.state = 'suspended';
        const resumed = Promise.withResolvers<void>();
        ctx.resume.mockReturnValueOnce(resumed.promise);
        const { result } = renderHook(() => usePreviewAudio());
        act(() => result.current.play('a', { kind: 'preset', presetId: 'a' }));
        expect(result.current.playingId).toBe('a');
        expect(ctx.resume).toHaveBeenCalledTimes(1);
        act(() => result.current.stop());
        await act(async () => {
            resumed.resolve();
            await resumed.promise;
        });
        expect(preset.render).not.toHaveBeenCalled();
        expect(ctx.createBufferSource).not.toHaveBeenCalled();
    });

    it('visibly reports a current failure and remains silent for a stale rejected render', async () => {
        const error = new Error('Unsupported chain');
        preset.render.mockRejectedValueOnce(error);
        const { result } = renderHook(() => usePreviewAudio());
        act(() => result.current.play('a', { kind: 'preset', presetId: 'a' }));
        await waitFor(() =>
            expect(preset.notify).toHaveBeenCalledWith('Could not preview this preset. Try another sound.', 'error')
        );
        expect(result.current.playingId).toBeNull();
        preset.notify.mockClear();
        const held = Promise.withResolvers<Awaited<ReturnType<typeof preset.render>>>();
        preset.render.mockReturnValueOnce(held.promise);
        act(() => result.current.play('b', { kind: 'preset', presetId: 'b' }));
        await waitFor(() => expect(preset.render).toHaveBeenCalledTimes(2));
        act(() => result.current.stop());
        await act(async () => {
            held.reject(error);
            await expect(held.promise).rejects.toBe(error);
        });
        expect(preset.notify).not.toHaveBeenCalled();
        expect(result.current.playingId).toBeNull();
    });

    it('silently clears a retired prepared contract before calling playback', async () => {
        const { ctx } = mockContext;
        preset.render.mockResolvedValueOnce({ buffer: previewBuffer(), isCurrent: () => false });
        const { result } = renderHook(() => usePreviewAudio());
        act(() => result.current.play('a', { kind: 'preset', presetId: 'a' }));
        await waitFor(() => expect(result.current.playingId).toBeNull());
        expect(preset.render).toHaveBeenCalledTimes(1);
        expect(ctx.createBufferSource).not.toHaveBeenCalled();
        expect(preset.notify).not.toHaveBeenCalled();
    });

    it('retains the original gesture authority and rechecks contract after actual held playback readiness', async () => {
        const { source } = mockContext;
        const engine = fixture.engine;
        if (!engine) {
            throw new Error('Missing engine fixture');
        }
        const ready = Promise.withResolvers<void>();
        const beginOriginal = engine.beginAudioPreviewIntent.bind(engine);
        let original: ReturnType<Engine['beginAudioPreviewIntent']> | undefined;
        const begin = vi.spyOn(engine, 'beginAudioPreviewIntent').mockImplementation(() => {
            const intent = beginOriginal();
            original = { ...intent, ready: ready.promise, release: vi.fn(intent.release) };
            return original;
        });
        const playback = vi.spyOn(barrelApi, 'playAudioBufferPreview');
        let currentContract = true;
        preset.render.mockResolvedValueOnce({ buffer: previewBuffer(), isCurrent: () => currentContract });
        const { result } = renderHook(() => usePreviewAudio());
        act(() => result.current.play('a', { kind: 'preset', presetId: 'a' }));
        await waitFor(() => expect(playback).toHaveBeenCalledTimes(1));
        const capability = playback.mock.calls[0]?.[0].intent;
        if (!original || !capability) {
            throw new Error('Missing admitted gesture');
        }
        expect(capability.signal).toBe(original.signal);
        expect(capability.ready).toBe(original.ready);
        expect(typeof capability.release).toBe('function');
        expect(capability.isCurrent()).toBe(true);
        expect(source.start).not.toHaveBeenCalled();
        currentContract = false;
        const activePlayback: ReturnType<typeof playback> = playback.mock.results[0]?.value;
        if (!activePlayback) {
            throw new Error('Missing actual ready continuation');
        }
        await act(async () => {
            ready.resolve();
            await expect(activePlayback.ready).rejects.toThrow('superseded before playback');
        });
        expect(original.signal.aborted).toBe(true);
        expect(original.release).toHaveBeenCalledTimes(1);
        expect(source.start).not.toHaveBeenCalled();
        expect(result.current.playingId).toBeNull();
        expect(preset.notify).not.toHaveBeenCalled();
        expect(begin).toHaveBeenCalledTimes(1);
    });

    it('visibly reports a genuine held output-restoration rejection through the real playback owner', async () => {
        const warn = vi.spyOn(logger, 'warn');
        const { source } = mockContext;
        const engine = fixture.engine;
        if (!engine) {
            throw new Error('Missing engine fixture');
        }
        const ready = Promise.withResolvers<void>();
        const beginOriginal = engine.beginAudioPreviewIntent.bind(engine);
        vi.spyOn(engine, 'beginAudioPreviewIntent').mockImplementation(() => ({
            ...beginOriginal(),
            ready: ready.promise,
        }));
        const playback = vi.spyOn(barrelApi, 'playAudioBufferPreview');
        preset.render.mockResolvedValueOnce({ buffer: previewBuffer(), isCurrent: () => true });
        const { result } = renderHook(() => usePreviewAudio());
        act(() => result.current.play('a', { kind: 'preset', presetId: 'a' }));
        await waitFor(() => expect(playback).toHaveBeenCalledTimes(1));
        const active: ReturnType<typeof playback> = playback.mock.results[0]?.value;
        if (!active) {
            throw new Error('Missing real playback owner');
        }
        const error = new Error('Listening output restoration failed');
        await act(async () => {
            ready.reject(error);
            await expect(active.ready).rejects.toBe(error);
        });
        expect(source.start).not.toHaveBeenCalled();
        expect(result.current.playingId).toBeNull();
        expect(preset.notify).toHaveBeenCalledWith('Could not preview this preset. Try another sound.', 'error');
        expect(preset.notify).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(
            expect.objectContaining({ message: 'Browser audio preview failed', cause: error })
        );
    });

    it('reports an imported playback that releases its current intent and returns null', async () => {
        vi.spyOn(barrelApi, 'playAudioBufferPreview').mockImplementation((input) => {
            input.intent?.release();
            return null;
        });
        const { result } = renderHook(() => usePreviewAudio());
        act(() => {
            result.current.library
                .begin({ failureMessage: 'Imported preview failed.' })
                ?.play('imported:1', previewBuffer());
        });
        await waitFor(() => expect(preset.notify).toHaveBeenCalledWith('Imported preview failed.', 'error'));
        expect(preset.notify).toHaveBeenCalledTimes(1);
    });

    it('reports an imported source start failure through the real playback owner', async () => {
        mockContext.source.start.mockImplementationOnce(() => {
            throw new Error('start failed');
        });
        const { result } = renderHook(() => usePreviewAudio());
        act(() => {
            result.current.library
                .begin({ failureMessage: 'Imported preview failed.' })
                ?.play('imported:1', previewBuffer());
        });
        await waitFor(() => expect(preset.notify).toHaveBeenCalledWith('Imported preview failed.', 'error'));
        expect(preset.notify).toHaveBeenCalledTimes(1);
    });

    it('stays silent when an imported preview is stopped before resume rejects', async () => {
        const resume = Promise.withResolvers<void>();
        mockContext.ctx.state = 'suspended';
        mockContext.ctx.resume.mockReturnValueOnce(resume.promise);
        const { result } = renderHook(() => usePreviewAudio());
        act(() => {
            result.current.library
                .begin({ failureMessage: 'Imported preview failed.' })
                ?.play('imported:1', previewBuffer());
            result.current.stop();
        });
        const error = new Error('late resume failure');
        await act(async () => {
            resume.reject(error);
            await expect(resume.promise).rejects.toBe(error);
        });
        expect(preset.notify).not.toHaveBeenCalled();
        expect(mockContext.source.start).not.toHaveBeenCalled();
    });

    it('visibly reports a genuine source start failure through the real playback owner', async () => {
        const warn = vi.spyOn(logger, 'warn');
        const { source } = mockContext;
        const error = new Error('Live source start failed');
        source.start.mockImplementationOnce(() => {
            throw error;
        });
        preset.render.mockResolvedValueOnce({ buffer: previewBuffer(), isCurrent: () => true });
        const { result } = renderHook(() => usePreviewAudio());
        act(() => result.current.play('a', { kind: 'preset', presetId: 'a' }));
        await waitFor(() => expect(source.start).toHaveBeenCalledTimes(1));
        expect(result.current.playingId).toBeNull();
        expect(preset.notify).toHaveBeenCalledWith('Could not preview this preset. Try another sound.', 'error');
        expect(preset.notify).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(
            expect.objectContaining({ message: 'Browser audio preview failed', cause: error })
        );
    });

    it.each(['stop', 'new', 'unmount', 'external'] as const)(
        'keeps held-ready %s withdrawal silent through actual playback settlement',
        async (withdrawal) => {
            const { ctx, source } = mockContext;
            const engine = fixture.engine;
            if (!engine) {
                throw new Error('Missing engine fixture');
            }
            const ready = Promise.withResolvers<void>();
            const beginOriginal = engine.beginAudioPreviewIntent.bind(engine);
            vi.spyOn(engine, 'beginAudioPreviewIntent').mockImplementationOnce(() => ({
                ...beginOriginal(),
                ready: ready.promise,
            }));
            const playback = vi.spyOn(barrelApi, 'playAudioBufferPreview');
            preset.render.mockResolvedValueOnce({ buffer: previewBuffer(), isCurrent: () => true });
            const { result, unmount } = renderHook(() => usePreviewAudio());
            act(() => result.current.play('a', { kind: 'preset', presetId: 'a' }));
            await waitFor(() => expect(playback).toHaveBeenCalledTimes(1));
            const active: ReturnType<typeof playback> = playback.mock.results[0]?.value;
            if (!active) {
                throw new Error('Missing actual playback');
            }
            act(() => {
                switch (withdrawal) {
                    case 'stop':
                        result.current.stop();
                        break;
                    case 'new':
                        result.current.play('b', previewBuffer());
                        break;
                    case 'unmount':
                        unmount();
                        break;
                    case 'external':
                        engine.beginExclusiveAudioPreviewIntent();
                        break;
                }
            });
            await act(async () => {
                ready.resolve();
                await expect(active.ready).rejects.toThrow('superseded before playback');
            });
            expect(source.start).not.toHaveBeenCalled();
            expect(preset.notify).not.toHaveBeenCalled();
            if (withdrawal === 'new') {
                expect(result.current.playingId).toBe('b');
                expect(ctx.createBufferSource).toHaveBeenCalledTimes(2);
            } else if (withdrawal !== 'unmount') {
                expect(result.current.playingId).toBeNull();
            }
        }
    );

    it('a newer preview invalidates an older cleanup witness before its actual error settles', async () => {
        const { sources, source } = mockContext;
        const engine = fixture.engine;
        if (!engine) {
            throw new Error('Missing engine fixture');
        }
        const ready = Promise.withResolvers<void>();
        const beginOriginal = engine.beginAudioPreviewIntent.bind(engine);
        let original: ReturnType<Engine['beginAudioPreviewIntent']> | undefined;
        vi.spyOn(engine, 'beginAudioPreviewIntent').mockImplementationOnce(() => {
            original = { ...beginOriginal(), ready: ready.promise };
            return original;
        });
        const playback = vi.spyOn(barrelApi, 'playAudioBufferPreview');
        preset.render.mockResolvedValueOnce({ buffer: previewBuffer(), isCurrent: () => true });
        const { result } = renderHook(() => usePreviewAudio());
        act(() => result.current.play('a', { kind: 'preset', presetId: 'a' }));
        await waitFor(() => expect(playback).toHaveBeenCalledTimes(1));
        const active: ReturnType<typeof playback> = playback.mock.results[0]?.value;
        if (!active || !original) {
            throw new Error('Missing original actual playback');
        }
        original.signal.addEventListener('abort', () => result.current.play('b', previewBuffer()), { once: true });
        const error = new Error('Old source failed');
        source.start.mockImplementationOnce(() => {
            throw error;
        });
        await act(async () => {
            ready.resolve();
            await expect(active.ready).rejects.toBe(error);
        });
        expect(source.start).toHaveBeenCalledTimes(1);
        expect(sources[1]?.start).toHaveBeenCalledTimes(1);
        expect(result.current.playingId).toBe('b');
        expect(preset.notify).not.toHaveBeenCalled();
    });

    it.each(['retired', 'valid'] as const)(
        'defers early ready rejection attribution until %s authoritative preparation settles',
        async (outcome) => {
            const warn = vi.spyOn(logger, 'warn');
            const engine = engineApi.audioEngine;
            const ready = Promise.withResolvers<void>();
            const held = Promise.withResolvers<Awaited<ReturnType<typeof preset.render>>>();
            const beginOriginal = engine.beginAudioPreviewIntent.bind(engine);
            vi.spyOn(engine, 'beginAudioPreviewIntent').mockImplementationOnce(() => ({
                ...beginOriginal(),
                ready: ready.promise,
            }));
            const playback = vi.spyOn(barrelApi, 'playAudioBufferPreview');
            preset.render.mockReturnValueOnce(held.promise);
            const { result } = renderHook(() => usePreviewAudio());
            act(() => result.current.play('a', { kind: 'preset', presetId: 'a' }));
            await waitFor(() => expect(preset.render).toHaveBeenCalledTimes(1));
            const error = new Error('Listening output failed before preparation settled');
            await act(async () => {
                ready.reject(error);
                await expect(ready.promise).rejects.toBe(error);
            });
            const earlyNotifications = preset.notify.mock.calls.length;
            const earlyWarnings = warn.mock.calls.length;
            await act(async () => {
                held.resolve(outcome === 'valid' ? { buffer: previewBuffer(), isCurrent: () => true } : null);
                await held.promise;
            });
            expect(earlyNotifications).toBe(0);
            expect(earlyWarnings).toBe(0);
            expect(result.current.playingId).toBeNull();
            if (outcome === 'retired') {
                expect(preset.notify).not.toHaveBeenCalled();
                expect(warn).not.toHaveBeenCalled();
                expect(mockContext.ctx.createBufferSource).not.toHaveBeenCalled();
            } else {
                const active: ReturnType<typeof playback> = playback.mock.results[0]?.value;
                if (!active) {
                    throw new Error('Missing actual failed playback');
                }
                await expect(active.ready).rejects.toBe(error);
                expect(preset.notify).toHaveBeenCalledTimes(1);
                expect(warn).toHaveBeenCalledTimes(1);
                expect(warn).toHaveBeenCalledWith(
                    expect.objectContaining({ message: 'Browser audio preview failed', cause: error })
                );
                expect(mockContext.source.start).not.toHaveBeenCalled();
            }
        }
    );

    it('keeps newer B audio, row and error ownership when rejected A cleanup reenters', async () => {
        const warn = vi.spyOn(logger, 'warn');
        const engine = engineApi.audioEngine;
        const beginOriginal = engine.beginAudioPreviewIntent.bind(engine);
        let original: ReturnType<Engine['beginAudioPreviewIntent']> | undefined;
        vi.spyOn(engine, 'beginAudioPreviewIntent').mockImplementationOnce(() => {
            original = beginOriginal();
            return original;
        });
        const held = Promise.withResolvers<Awaited<ReturnType<typeof preset.render>>>();
        preset.render.mockReturnValueOnce(held.promise);
        const { result } = renderHook(() => usePreviewAudio());
        act(() => result.current.play('a', { kind: 'preset', presetId: 'a' }));
        await waitFor(() => expect(preset.render).toHaveBeenCalledTimes(1));
        if (!original) {
            throw new Error('Missing actual original gesture');
        }
        const newer = previewBuffer();
        original.signal.addEventListener('abort', () => result.current.play('b', newer), { once: true });
        const error = new Error('Current A render failed before reentrant cleanup');
        await act(async () => {
            held.reject(error);
            await expect(held.promise).rejects.toBe(error);
        });
        expect(mockContext.source.buffer).toBe(newer);
        expect(mockContext.source.start).toHaveBeenCalledTimes(1);
        expect(result.current.playingId).toBe('b');
        expect(warn).not.toHaveBeenCalled();
        expect(preset.notify).not.toHaveBeenCalled();
    });

    it('keeps newer pending B through null A retirement and later starts only B', async () => {
        const warn = vi.spyOn(logger, 'warn');
        const engine = engineApi.audioEngine;
        const beginOriginal = engine.beginAudioPreviewIntent.bind(engine);
        let original: ReturnType<Engine['beginAudioPreviewIntent']> | undefined;
        vi.spyOn(engine, 'beginAudioPreviewIntent').mockImplementationOnce(() => {
            original = beginOriginal();
            return original;
        });
        const a = Promise.withResolvers<Awaited<ReturnType<typeof preset.render>>>();
        const b = Promise.withResolvers<Awaited<ReturnType<typeof preset.render>>>();
        preset.render.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
        const { result } = renderHook(() => usePreviewAudio());
        act(() => result.current.play('a', { kind: 'preset', presetId: 'a' }));
        await waitFor(() => expect(preset.render).toHaveBeenCalledTimes(1));
        if (!original) {
            throw new Error('Missing actual original gesture');
        }
        original.signal.addEventListener('abort', () => result.current.play('b', { kind: 'preset', presetId: 'b' }), {
            once: true,
        });
        await act(async () => {
            a.resolve(null);
            await a.promise;
        });
        await waitFor(() => expect(preset.render).toHaveBeenCalledTimes(2));
        const pendingRow = result.current.playingId;
        const newer = previewBuffer();
        await act(async () => {
            b.resolve({ buffer: newer, isCurrent: () => true });
            await b.promise;
        });
        expect(pendingRow).toBe('b');
        expect(result.current.playingId).toBe('b');
        expect(mockContext.source.buffer).toBe(newer);
        expect(mockContext.source.start).toHaveBeenCalledTimes(1);
        expect(warn).not.toHaveBeenCalled();
        expect(preset.notify).not.toHaveBeenCalled();
    });

    it('keeps reentrant B when outer C retires A before admission', () => {
        const engine = engineApi.audioEngine;
        const beginOriginal = engine.beginAudioPreviewIntent.bind(engine);
        let original: ReturnType<Engine['beginAudioPreviewIntent']> | undefined;
        vi.spyOn(engine, 'beginAudioPreviewIntent').mockImplementationOnce(() => {
            original = beginOriginal();
            return original;
        });
        const { result } = renderHook(() => usePreviewAudio());
        act(() => result.current.play('a', previewBuffer()));
        if (!original) {
            throw new Error('Missing actual original gesture');
        }
        const newer = previewBuffer();
        const outer = previewBuffer();
        original.signal.addEventListener('abort', () => result.current.play('b', newer), { once: true });
        act(() => result.current.play('c', outer));
        expect(mockContext.source.stop).toHaveBeenCalledTimes(1);
        expect(mockContext.sources[1]?.buffer).toBe(newer);
        expect(mockContext.sources[1]?.start).toHaveBeenCalledTimes(1);
        expect(mockContext.sources.some((source) => source.buffer === outer)).toBe(false);
        expect(result.current.playingId).toBe('b');
        expect(preset.notify).not.toHaveBeenCalled();
    });

    it('keeps reentrant B when real engine admission aborts an exclusive gesture', () => {
        const engine = engineApi.audioEngine;
        const exclusive = engine.beginExclusiveAudioPreviewIntent();
        const { result } = renderHook(() => usePreviewAudio());
        const newer = previewBuffer();
        const outer = previewBuffer();
        exclusive.signal.addEventListener('abort', () => result.current.play('b', newer), { once: true });
        act(() => result.current.play('c', outer));
        expect(exclusive.signal.aborted).toBe(true);
        expect(mockContext.source.buffer).toBe(newer);
        expect(mockContext.source.start).toHaveBeenCalledTimes(1);
        expect(mockContext.sources.some((source) => source.buffer === outer)).toBe(false);
        expect(result.current.playingId).toBe('b');
    });

    it('Stop clears only its own row when actual release starts newer B', () => {
        const engine = engineApi.audioEngine;
        const beginOriginal = engine.beginAudioPreviewIntent.bind(engine);
        let original: ReturnType<Engine['beginAudioPreviewIntent']> | undefined;
        vi.spyOn(engine, 'beginAudioPreviewIntent').mockImplementationOnce(() => {
            original = beginOriginal();
            return original;
        });
        const { result } = renderHook(() => usePreviewAudio());
        act(() => result.current.play('a', previewBuffer()));
        if (!original) {
            throw new Error('Missing actual original gesture');
        }
        const newer = previewBuffer();
        original.signal.addEventListener('abort', () => result.current.play('b', newer), { once: true });
        act(() => result.current.stop());
        expect(mockContext.source.stop).toHaveBeenCalledTimes(1);
        expect(mockContext.sources[1]?.buffer).toBe(newer);
        expect(mockContext.sources[1]?.start).toHaveBeenCalledTimes(1);
        expect(result.current.playingId).toBe('b');
    });

    it('unmount rejects reentrant admissions from the outgoing real gesture', () => {
        const engine = engineApi.audioEngine;
        const beginOriginal = engine.beginAudioPreviewIntent.bind(engine);
        let original: ReturnType<Engine['beginAudioPreviewIntent']> | undefined;
        vi.spyOn(engine, 'beginAudioPreviewIntent').mockImplementationOnce(() => {
            original = beginOriginal();
            return original;
        });
        const { result, unmount } = renderHook(() => usePreviewAudio());
        act(() => result.current.play('a', previewBuffer()));
        if (!original) {
            throw new Error('Missing actual original gesture');
        }
        const newer = previewBuffer();
        original.signal.addEventListener('abort', () => result.current.play('b', newer), { once: true });
        unmount();
        expect(mockContext.source.stop).toHaveBeenCalledTimes(1);
        expect(mockContext.sources.some((source) => source.buffer === newer)).toBe(false);
        expect(preset.notify).not.toHaveBeenCalled();
    });

    it('delegates each original release authority at most once through repeated Stop', () => {
        const engine = engineApi.audioEngine;
        const beginOriginal = engine.beginAudioPreviewIntent.bind(engine);
        const original = beginOriginal();
        const release = vi.fn(original.release);
        vi.spyOn(engine, 'beginAudioPreviewIntent').mockReturnValueOnce({ ...original, release });
        const { result } = renderHook(() => usePreviewAudio());
        act(() => result.current.play('a', previewBuffer()));
        act(() => result.current.stop());
        act(() => result.current.stop());
        expect(mockContext.source.stop).toHaveBeenCalledTimes(1);
        expect(release).toHaveBeenCalledTimes(1);
        expect(original.signal.aborted).toBe(true);
    });
});
