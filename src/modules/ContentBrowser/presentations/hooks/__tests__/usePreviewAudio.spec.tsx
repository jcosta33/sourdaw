import { preset } from '../../../__tests__/previewAudioMocks';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import * as barrelApi from '#/modules/AudioEngine/useCases';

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

describe('prepared preview ownership and errors', () => {
    let mockContext: ReturnType<typeof resetPreviewAudioFixture>;

    beforeEach(() => {
        mockContext = resetPreviewAudioFixture();
    });
    afterEach(cleanupPreviewAudioFixture);
    afterAll(teardownPreviewAudioFixture);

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
