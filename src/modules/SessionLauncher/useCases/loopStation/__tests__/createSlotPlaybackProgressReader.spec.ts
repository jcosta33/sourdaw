import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createSlotPlaybackProgressReader } from '../createSlotPlaybackProgressReader';
import { loopSlotAudio, type LoopSlotPlayback } from '../loopSlotAudio';

const audio = vi.hoisted(() => ({ getAudioContext: vi.fn(), getCachedAudioBuffer: vi.fn() }));
vi.mock('#/modules/AudioEngine/useCases', () => ({
    getAudioContext: audio.getAudioContext,
    getCachedAudioBuffer: audio.getCachedAudioBuffer,
}));

const context = { currentTime: 0, sampleRate: 48000, state: 'running' };
const cacheHold = { retain: vi.fn(), release: vi.fn() };
function voice(startFrame: number) {
    return {
        startFrame,
        sampleRate: 48000,
        ready: Promise.resolve(),
        isSounding: vi.fn(() => true),
        prepareBufferReplacement: vi.fn(() => ({ commit: vi.fn(), cancel: vi.fn() })),
        replaceBuffer: vi.fn(),
        openOverdubPreview: vi.fn(() => ({
            prepare: vi.fn().mockResolvedValue(undefined),
            finish: vi.fn<() => number | undefined>(),
            dispose: vi.fn(),
        })),
        stop: vi.fn(),
    } satisfies NonNullable<LoopSlotPlayback['playing']>;
}
function install(slotId: string, startFrame: number) {
    const playing = voice(startFrame);
    loopSlotAudio.set(slotId, { kind: 'loop', bufferId: slotId, cacheHold, playing });
    return playing;
}

describe('createSlotPlaybackProgressReader', () => {
    beforeEach(() => {
        context.currentTime = 0;
        context.state = 'running';
        audio.getAudioContext.mockReturnValue(context);
        audio.getCachedAudioBuffer.mockReturnValue({ length: 44100, sampleRate: 44100 });
    });
    afterEach(() => {
        loopSlotAudio.clear();
        vi.resetAllMocks();
    });

    it('uses each launch frame on the same clock and counts exact PCM wraps', () => {
        install('first', 12000);
        install('second', 24000);
        const first = createSlotPlaybackProgressReader('first');
        const second = createSlotPlaybackProgressReader('second');
        expect(first).not.toBeNull();
        expect(second).not.toBeNull();
        context.currentTime = 11999 / 48000;
        expect(first?.()).toEqual({ fraction: 0, completedPasses: 0 });
        context.currentTime = 59999 / 48000;
        expect(first?.()).toEqual({ fraction: 47999 / 48000, completedPasses: 0 });
        expect(second?.()).toEqual({ fraction: 35999 / 48000, completedPasses: 0 });
        context.currentTime = 60000 / 48000;
        expect(first?.()).toEqual({ fraction: 0, completedPasses: 1 });
        expect(second?.()).toEqual({ fraction: 0.75, completedPasses: 0 });
        context.currentTime = 108000 / 48000;
        expect(first?.()).toEqual({ fraction: 0, completedPasses: 2 });
        expect(audio.getCachedAudioBuffer).toHaveBeenCalledTimes(2);
    });

    it('counts an exact cross-rate seam without accumulating period rounding', () => {
        audio.getCachedAudioBuffer.mockReturnValue({ length: 239, sampleRate: 44100 });
        install('slot', 0);
        const read = createSlotPlaybackProgressReader('slot');
        context.currentTime = 38239 / 48000;
        expect(read?.()?.completedPasses).toBe(146);
        context.currentTime = 38240 / 48000;
        expect(read?.()).toEqual({ fraction: 0, completedPasses: 147 });
    });

    it('retires a live reader when its owner replaces the playing voice', () => {
        install('slot', 12000);
        const read = createSlotPlaybackProgressReader('slot');
        const owner = loopSlotAudio.get('slot');
        if (!owner || owner.kind !== 'loop') {
            throw new Error('Expected playback owner');
        }
        context.currentTime = 12000 / 48000;
        expect(read?.()).toEqual({ fraction: 0, completedPasses: 0 });
        owner.playing = voice(24000);
        expect(read?.()).toBeNull();
    });

    it('retires readers when stopped, replaced, or their context changes', () => {
        install('slot', 12000);
        const old = createSlotPlaybackProgressReader('slot');
        const owner = loopSlotAudio.get('slot');
        if (!owner || owner.kind !== 'loop') {
            throw new Error('Expected playback owner');
        }
        owner.playing = null;
        expect(old?.()).toBeNull();
        owner.playing = voice(24000);
        expect(old?.()).toBeNull();
        const fresh = createSlotPlaybackProgressReader('slot');
        context.currentTime = 24000 / 48000;
        expect(fresh?.()).toEqual({ fraction: 0, completedPasses: 0 });
        context.state = 'closed';
        expect(fresh?.()).toBeNull();
        context.state = 'running';
        const contextReader = createSlotPlaybackProgressReader('slot');
        audio.getAudioContext.mockReturnValue({ ...context, currentTime: 0 });
        expect(contextReader?.()).toBeNull();
        audio.getAudioContext.mockReturnValue(context);
        const replacedOwnerReader = createSlotPlaybackProgressReader('slot');
        install('slot', 48000);
        expect(replacedOwnerReader?.()).toBeNull();
        const clearedReader = createSlotPlaybackProgressReader('slot');
        loopSlotAudio.delete('slot');
        expect(clearedReader?.()).toBeNull();
        install('slot', 72000);
        context.state = 'closed';
        expect(createSlotPlaybackProgressReader('slot')?.()).toBeNull();
    });
});
