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

const audio = { context, gain, strip };

function schedule(input: Parameters<typeof scheduleLoopStationBuffer>[0], engine: LoopStationEngine = loopEngine) {
    return scheduleLoopStationBuffer(input, engine);
}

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

    it('refuses an unpublished replacement that cannot start without changing the current voice or preview', () => {
        const base = source();
        const candidate = source();
        const gate = { gain: { value: 1, setValueAtTime: vi.fn() }, connect: vi.fn(), disconnect: vi.fn() };
        audio.context.createGain.mockReturnValueOnce(audio.gain).mockReturnValueOnce(gate);
        audio.context.createBufferSource.mockReturnValueOnce(base).mockReturnValueOnce(candidate);
        const loop = schedule({ trackId: 'track', buffer: pcm(), volume: 1 });
        audio.context.currentTime = 0.115;
        candidate.start.mockImplementation(() => {
            throw new Error('Candidate start refused');
        });

        expect(() => loop.prepareBufferReplacement(pcm())).toThrow('Candidate start refused');
        expect(loop.isSounding()).toBe(true);
        expect(base.stop).not.toHaveBeenCalled();
        expect(preview.silenceAt).not.toHaveBeenCalled();
        expect(gate.gain.value).toBe(0);
        expect(gate.disconnect).toHaveBeenCalledExactlyOnceWith();
        expect(candidate.disconnect).toHaveBeenCalledExactlyOnceWith();
    });

    it('cancels only the staged source when the owning document aborts', () => {
        const base = source();
        const candidate = source();
        const gate = { gain: { value: 1, setValueAtTime: vi.fn() }, connect: vi.fn(), disconnect: vi.fn() };
        audio.context.createGain.mockReturnValueOnce(audio.gain).mockReturnValueOnce(gate);
        audio.context.createBufferSource.mockReturnValueOnce(base).mockReturnValueOnce(candidate);
        const loop = schedule({ trackId: 'track', buffer: pcm(), volume: 1 });
        audio.context.currentTime = 0.115;
        const replacement = loop.prepareBufferReplacement(pcm());

        expect(gate.gain.value).toBe(0);
        expect(candidate.start).toHaveBeenCalledExactlyOnceWith(0.21, 0);
        replacement.cancel();
        replacement.cancel();
        expect(loop.isSounding()).toBe(true);
        expect(base.stop).not.toHaveBeenCalled();
        expect(preview.silenceAt).not.toHaveBeenCalled();
        expect(gate.gain.setValueAtTime).not.toHaveBeenCalled();
        expect(candidate.stop).toHaveBeenCalledExactlyOnceWith();
        expect(candidate.disconnect).toHaveBeenCalledExactlyOnceWith();
        expect(gate.disconnect).toHaveBeenCalledExactlyOnceWith();
    });

    it('disposes a muted candidate whose incumbent has already been replaced', () => {
        const base = source();
        const candidate = source();
        const successor = source();
        const gate = { gain: { value: 1, setValueAtTime: vi.fn() }, connect: vi.fn(), disconnect: vi.fn() };
        audio.context.createGain.mockReturnValueOnce(audio.gain).mockReturnValueOnce(gate);
        audio.context.createBufferSource
            .mockReturnValueOnce(base)
            .mockReturnValueOnce(candidate)
            .mockReturnValueOnce(successor);
        const loop = schedule({ trackId: 'track', buffer: pcm(), volume: 1 });
        audio.context.currentTime = 0.115;
        const replacement = loop.prepareBufferReplacement(pcm());
        loop.replaceBuffer(pcm());

        expect(() => replacement.commit()).toThrow('The scheduled replacement no longer owns this loop.');
        expect(base.stop).toHaveBeenCalledExactlyOnceWith(0.21);
        expect(successor.start).toHaveBeenCalledExactlyOnceWith(0.21, 0);
        expect(successor.stop).not.toHaveBeenCalled();
        expect(gate.gain.setValueAtTime).not.toHaveBeenCalled();
        expect(candidate.stop).toHaveBeenCalledExactlyOnceWith();
        expect(gate.disconnect).toHaveBeenCalledExactlyOnceWith();
        loop.stop();
        expect(successor.stop).toHaveBeenCalledExactlyOnceWith();
    });

    it('keeps the incumbent and restores preview sound at the same wrap if unmuting the candidate is refused', () => {
        const base = source();
        const candidate = source();
        const setValueAtTime = vi.fn(() => {
            throw new Error('Candidate gain scheduling refused');
        });
        const gate = { gain: { value: 1, setValueAtTime }, connect: vi.fn(), disconnect: vi.fn() };
        audio.context.createGain.mockReturnValueOnce(audio.gain).mockReturnValueOnce(gate);
        audio.context.createBufferSource.mockReturnValueOnce(base).mockReturnValueOnce(candidate);
        const loop = schedule({ trackId: 'track', buffer: pcm(), volume: 1 });
        loop.openOverdubPreview({
            snapshot: pcm(),
            playbackDelay: 0,
            feedback: 0.5,
            fadeFrames: 0,
            onFailure: vi.fn(),
        });
        audio.context.currentTime = 0.115;
        const replacement = loop.prepareBufferReplacement(pcm());

        expect(() => replacement.commit()).toThrow('Candidate gain scheduling refused');
        replacement.cancel();
        expect(setValueAtTime).toHaveBeenCalledExactlyOnceWith(1, 0.21);
        expect(preview.silenceAt).toHaveBeenCalledExactlyOnceWith(210);
        expect(preview.keepSoundingFrom).toHaveBeenCalledExactlyOnceWith(210);
        expect(preview.dispose).not.toHaveBeenCalled();
        expect(base.stop).not.toHaveBeenCalled();
        expect(loop.isSounding()).toBe(true);
        expect(candidate.stop).toHaveBeenCalledExactlyOnceWith();
        expect(candidate.disconnect).toHaveBeenCalledExactlyOnceWith();
        expect(gate.disconnect).toHaveBeenCalledExactlyOnceWith();
        loop.stop();
        expect(preview.dispose).toHaveBeenCalledExactlyOnceWith();
    });

    it('unmutes and retires the incumbent together at the next wrap after a late commit', () => {
        const base = source();
        const candidate = source();
        const gate = { gain: { value: 1, setValueAtTime: vi.fn() }, connect: vi.fn(), disconnect: vi.fn() };
        audio.context.createGain.mockReturnValueOnce(audio.gain).mockReturnValueOnce(gate);
        audio.context.createBufferSource.mockReturnValueOnce(base).mockReturnValueOnce(candidate);
        const loop = schedule({ trackId: 'track', buffer: pcm(), volume: 1 });
        loop.openOverdubPreview({
            snapshot: pcm(),
            playbackDelay: 0,
            feedback: 0.5,
            fadeFrames: 0,
            onFailure: vi.fn(),
        });
        audio.context.currentTime = 0.115;
        const replacement = loop.prepareBufferReplacement(pcm());
        expect(candidate.start).toHaveBeenCalledExactlyOnceWith(0.21, 0);
        expect(base.stop).not.toHaveBeenCalled();
        expect(preview.silenceAt).not.toHaveBeenCalled();

        audio.context.currentTime = 0.215;
        replacement.commit();
        replacement.cancel();
        expect(gate.gain.setValueAtTime).toHaveBeenCalledExactlyOnceWith(1, 0.31);
        expect(preview.silenceAt).toHaveBeenCalledExactlyOnceWith(310);
        expect(base.stop).toHaveBeenCalledExactlyOnceWith(0.31);
        expect(candidate.start).toHaveBeenCalledTimes(1);
        expect(candidate.stop).not.toHaveBeenCalled();
        base.onended?.();
        expect(preview.dispose).toHaveBeenCalledExactlyOnceWith();
        loop.stop();
        expect(candidate.stop).toHaveBeenCalledExactlyOnceWith();
        expect(gate.disconnect).toHaveBeenCalledExactlyOnceWith();
    });

    it('starts and stops at one original wrap, then retires both connected sources on Stop', () => {
        const base = source();
        const layer = source();
        base.connect.mockImplementation(() => {
            context.currentTime = 0.01;
        });
        context.createBufferSource.mockReturnValueOnce(base).mockReturnValueOnce(layer);
        const loop = schedule({ trackId: 'track', buffer: pcm(), volume: 0.7 }, loopEngine);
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
        const loop = schedule({ trackId: 'track', buffer: base, volume: 1 }, loopEngine);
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
        const loop = schedule({ trackId: 'track', buffer: pcm(), volume: 1 }, loopEngine);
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
