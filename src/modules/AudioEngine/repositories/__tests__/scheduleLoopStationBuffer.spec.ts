import { beforeEach, describe, expect, it, vi } from 'vitest';

import { asBaseAudioContext, createMockAudioContext, createMockAudioNode } from '#/helpers/__tests__/audioContext.mock';

import { scheduleLoopStationBuffer } from '../scheduleLoopStationBuffer';

type LoopStationEngine = Parameters<typeof scheduleLoopStationBuffer>[1];

const context = createMockAudioContext();
context.sampleRate = 1_000;
const gain = createMockAudioNode('gain');
context.createGain = vi.fn(() => gain);
const strip = { gainNode: createMockAudioNode('gain') };
const engineDouble = {
    context: asBaseAudioContext(context),
    getTrackStrip: () => strip,
    isAudioAvailable: (() => true) satisfies LoopStationEngine['isAudioAvailable'],
};
// jsdom has no AudioContext, so the shared mock context and strip stand in for the engine's own nodes.
const loopEngine = engineDouble as unknown as LoopStationEngine;

const preview = vi.hoisted(() => ({
    prepare: vi.fn(),
    finish: vi.fn(),
    dispose: vi.fn(),
    silenceAt: vi.fn(),
    keepSoundingFrom: vi.fn(),
}));
vi.mock('../createLoopStationOverdubPreview', () => ({ createLoopStationOverdubPreview: () => preview }));

function source() {
    return { ...createMockAudioNode('buffer-source'), onended: null as (() => void) | null };
}

function pcm(length = 100, sampleRate = context.sampleRate): AudioBuffer {
    return { length, sampleRate } as AudioBuffer;
}

describe('Loop Station playback replacement', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        context.currentTime = 0;
    });

    it('starts and stops at one original wrap, then retires both connected sources on Stop', () => {
        const base = source();
        const layer = source();
        base.connect.mockImplementation(() => {
            context.currentTime = 0.01;
        });
        context.createBufferSource.mockReturnValueOnce(base).mockReturnValueOnce(layer);
        const loop = scheduleLoopStationBuffer({ trackId: 'track', buffer: pcm(), volume: 0.7 }, loopEngine);
        expect(loop.startFrame).toBe(20);
        expect(base.start).toHaveBeenCalledExactlyOnceWith(0.02, 0);
        expect(loop.isSounding()).toBe(false);

        context.currentTime = 0.115;
        const replacement = pcm();
        loop.replaceBuffer(replacement);
        expect(layer.buffer).toBe(replacement);
        expect(layer.start).toHaveBeenCalledExactlyOnceWith(0.22, 0);
        expect(base.stop).toHaveBeenCalledExactlyOnceWith(0.22);
        expect(base.disconnect).not.toHaveBeenCalled();
        expect(layer.connect).toHaveBeenCalledExactlyOnceWith(gain);
        expect(gain.connect).toHaveBeenCalledExactlyOnceWith(strip.gainNode);
        expect(gain.gain.value).toBe(0.7);
        expect(loop.isSounding()).toBe(false);

        loop.stop();
        loop.stop();
        expect(base.stop).toHaveBeenLastCalledWith();
        expect(base.stop).toHaveBeenCalledTimes(2);
        expect(layer.stop).toHaveBeenCalledExactlyOnceWith();
        expect(base.disconnect).toHaveBeenCalledTimes(1);
        expect(layer.disconnect).toHaveBeenCalledTimes(1);
        expect(gain.disconnect).toHaveBeenCalledTimes(1);
    });

    it('silences the live preview at the exact replacement frame and retires only its owner', () => {
        const source1 = source();
        const source2 = source();
        context.createBufferSource.mockReturnValueOnce(source1).mockReturnValueOnce(source2);
        const base = pcm();
        const loop = scheduleLoopStationBuffer({ trackId: 'track', buffer: base, volume: 1 }, loopEngine);
        loop.openOverdubPreview({
            snapshot: base,
            playbackDelay: 0,
            feedback: 0.5,
            fadeFrames: 0,
            onFailure: vi.fn(),
        });
        context.currentTime = 0.115;
        loop.replaceBuffer(pcm());

        expect(preview.silenceAt).toHaveBeenCalledExactlyOnceWith(210);
        expect(source1.stop).toHaveBeenCalledExactlyOnceWith(0.21);
        expect(source2.start).toHaveBeenCalledExactlyOnceWith(0.21, 0);
        expect(preview.silenceAt.mock.invocationCallOrder[0]).toBeLessThan(source2.start.mock.invocationCallOrder[0]!);
        expect(preview.dispose).not.toHaveBeenCalled();
        source1.onended?.();
        expect(preview.dispose).toHaveBeenCalledExactlyOnceWith();
        loop.stop();
        expect(preview.dispose).toHaveBeenCalledTimes(1);
    });

    it('keeps the original source running when replacement start fails or PCM changes clock', () => {
        const base = source();
        const rejected = source();
        rejected.start.mockImplementation(() => {
            throw new Error('Replacement start failed');
        });
        context.createBufferSource.mockReturnValueOnce(base).mockReturnValueOnce(rejected);
        const loop = scheduleLoopStationBuffer({ trackId: 'track', buffer: pcm(), volume: 1 }, loopEngine);
        context.currentTime = 0.25;
        expect(() => loop.replaceBuffer(pcm(101))).toThrow('does not match');
        expect(() => loop.replaceBuffer(pcm(100, 900))).toThrow('does not match');
        expect(() => loop.replaceBuffer(pcm())).toThrow('Replacement start failed');
        expect(rejected.disconnect).toHaveBeenCalledTimes(1);
        expect(base.stop).not.toHaveBeenCalled();
        expect(base.disconnect).not.toHaveBeenCalled();
        expect(loop.isSounding()).toBe(true);
        loop.stop();
    });
});
