import { webAudio } from '../../../__tests__/previewAudioMocks';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readSampleOutline } from '#/utils/sampleOutline';

import { usePreviewAudio } from '../usePreviewAudio';
import {
    engineApi,
    fixture,
    previewBuffer,
    cleanupPreviewAudioFixture,
    resetPreviewAudioFixture,
    teardownPreviewAudioFixture,
    type Engine,
} from '../../../__tests__/previewAudioFixtures';

/** A reading begun now finishes only after every earlier one has had the turn it was waiting for. */
function readLaterOutline(): ReturnType<typeof readSampleOutline> {
    return readSampleOutline('later', previewBuffer(), new AbortController().signal);
}

describe('preview buffer and waveform lifecycle', () => {
    let mockContext: ReturnType<typeof resetPreviewAudioFixture>;

    beforeEach(() => {
        mockContext = resetPreviewAudioFixture();
    });
    afterEach(cleanupPreviewAudioFixture);
    afterAll(teardownPreviewAudioFixture);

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
});
