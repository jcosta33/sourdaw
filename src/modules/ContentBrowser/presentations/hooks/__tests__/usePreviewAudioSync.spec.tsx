import '../../../__tests__/previewAudioMocks';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as barrelApi from '#/modules/AudioEngine/useCases';

import { usePreviewAudio } from '../usePreviewAudio';
import {
    engineApi,
    previewBuffer,
    cleanupPreviewAudioFixture,
    resetPreviewAudioFixture,
    teardownPreviewAudioFixture,
} from '../../../__tests__/previewAudioFixtures';

describe('synced preview scheduling', () => {
    let mockContext: ReturnType<typeof resetPreviewAudioFixture>;

    beforeEach(() => {
        mockContext = resetPreviewAudioFixture();
    });
    afterEach(cleanupPreviewAudioFixture);
    afterAll(teardownPreviewAudioFixture);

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
});
