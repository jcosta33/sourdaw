import '../../../__tests__/previewAudioMocks';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as barrelApi from '#/modules/AudioEngine/useCases';
import { auditionOutputStore } from '#/modules/ControlRoom/stores';

import {
    engineApi,
    preset,
    previewBuffer,
    webAudio,
    cleanupPreviewAudioFixture,
    resetPreviewAudioFixture,
    teardownPreviewAudioFixture,
} from '../../../__tests__/previewAudioFixtures';
import { previewImportedSample } from '../previewImportedSample';
import { usePreviewAudio } from '../usePreviewAudio';

describe('preview routing and level', () => {
    let mockContext: ReturnType<typeof resetPreviewAudioFixture>;

    beforeEach(() => {
        mockContext = resetPreviewAudioFixture();
    });
    afterEach(cleanupPreviewAudioFixture);
    afterAll(teardownPreviewAudioFixture);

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
});
