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
        context.baseLatency = 0.01;
    });

    it('refuses an unpublished replacement that cannot start without changing the current voice or preview', () => {
        const base = source();
        const candidate = source();
        const gate = createMockAudioNode('gain');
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
        const gate = createMockAudioNode('gain');
        audio.context.createGain.mockReturnValueOnce(audio.gain).mockReturnValueOnce(gate);
        audio.context.createBufferSource.mockReturnValueOnce(base).mockReturnValueOnce(candidate);
        const loop = schedule({ trackId: 'track', buffer: pcm(), volume: 1 });
        audio.context.currentTime = 0.115;
        const replacement = loop.prepareBufferReplacement(pcm());

        expect(gate.gain.value).toBe(0);
        expect(candidate.start).toHaveBeenCalledExactlyOnceWith(0.22, 0);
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
        const gate = createMockAudioNode('gain');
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
        expect(base.stop).toHaveBeenCalledExactlyOnceWith(0.22);
        expect(successor.start).toHaveBeenCalledExactlyOnceWith(0.22, 0);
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
        const gate = createMockAudioNode('gain');
        gate.gain.setValueAtTime.mockImplementation(() => {
            throw new Error('Candidate gain scheduling refused');
        });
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
        expect(gate.gain.setValueAtTime).toHaveBeenCalledExactlyOnceWith(1, 0.22);
        expect(preview.silenceAt).toHaveBeenCalledExactlyOnceWith(220);
        expect(preview.keepSoundingFrom).toHaveBeenCalledExactlyOnceWith(220);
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
        const gate = createMockAudioNode('gain');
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
        expect(candidate.start).toHaveBeenCalledExactlyOnceWith(0.22, 0);
        expect(base.stop).not.toHaveBeenCalled();
        expect(preview.silenceAt).not.toHaveBeenCalled();

        audio.context.currentTime = 0.215;
        replacement.commit();
        replacement.cancel();
        expect(gate.gain.setValueAtTime).toHaveBeenCalledExactlyOnceWith(1, 0.32);
        expect(preview.silenceAt).toHaveBeenCalledExactlyOnceWith(320);
        expect(base.stop).toHaveBeenCalledExactlyOnceWith(0.32);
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
        expect(loop.startFrame).toBe(30);
        expect(base.start).toHaveBeenCalledExactlyOnceWith(0.03, 0);
        expect(loop.isSounding()).toBe(false);

        context.currentTime = 0.115;
        const replacement = pcm();
        loop.replaceBuffer(replacement);
        expect(layer.buffer).toBe(replacement);
        expect(layer.start).toHaveBeenCalledExactlyOnceWith(0.23, 0);
        expect(base.stop).toHaveBeenCalledExactlyOnceWith(0.23);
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

        expect(preview.silenceAt).toHaveBeenCalledExactlyOnceWith(220);
        expect(source1.stop).toHaveBeenCalledExactlyOnceWith(0.22);
        expect(source2.start).toHaveBeenCalledExactlyOnceWith(0.22, 0);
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

    it('advances nextWrapFrame past context baseLatency when replacing a running loop', () => {
        const base = source();
        const layer = source();
        context.createBufferSource.mockReturnValueOnce(base).mockReturnValueOnce(layer);
        const loop = schedule({ trackId: 'track', buffer: pcm(), volume: 1 }, loopEngine);
        expect(loop.startFrame).toBe(20);
        expect(base.start).toHaveBeenCalledExactlyOnceWith(0.02, 0);

        context.baseLatency = 0.05;
        context.currentTime = 0.165;
        loop.replaceBuffer(pcm());

        expect(layer.start).toHaveBeenCalledExactlyOnceWith(0.32, 0);
        expect(base.stop).toHaveBeenCalledExactlyOnceWith(0.32);
        loop.stop();
    });

    it('launches behind-phase anchored playback at earliestFrame with exact sample offset and preserves grid wraps', () => {
        const base = source();
        const candidate = source();
        const layer = source();
        const gate = createMockAudioNode('gain');
        context.createGain.mockReturnValueOnce(gain).mockReturnValueOnce(gate);
        context.createBufferSource.mockReturnValueOnce(base).mockReturnValueOnce(candidate).mockReturnValueOnce(layer);
        context.currentTime = 0.05;
        context.baseLatency = 0.01;

        const loop = schedule({ trackId: 'track', buffer: pcm(), volume: 1, anchorFrame: 45 });
        expect(loop.startFrame).toBe(45);
        expect(base.start).toHaveBeenCalledExactlyOnceWith(0.07, 0.025);

        context.currentTime = 0.069;
        expect(loop.isSounding()).toBe(false);
        context.currentTime = 0.07;
        expect(loop.isSounding()).toBe(true);

        context.currentTime = 0.115;
        const replacement = loop.prepareBufferReplacement(pcm());
        expect(candidate.start).toHaveBeenCalledExactlyOnceWith(0.145, 0);
        replacement.cancel();

        context.currentTime = 0.215;
        loop.replaceBuffer(pcm());
        expect(layer.start).toHaveBeenCalledExactlyOnceWith(0.245, 0);
        expect(base.stop).toHaveBeenCalledExactlyOnceWith(0.245);
        loop.stop();
    });

    it('wraps offsetSeconds modulo period when anchorFrame is more than one period behind frameWithLead', () => {
        const base = source();
        const layer = source();
        context.createBufferSource.mockReturnValueOnce(base).mockReturnValueOnce(layer);
        context.currentTime = 0.35;
        context.baseLatency = 0.01;

        const loop = schedule({ trackId: 'track', buffer: pcm(), volume: 1, anchorFrame: 125 });
        expect(loop.startFrame).toBe(125);
        expect(base.start).toHaveBeenCalledExactlyOnceWith(0.37, 0.045);

        context.currentTime = 0.37;
        expect(loop.isSounding()).toBe(true);
        loop.replaceBuffer(pcm());
        expect(layer.start).toHaveBeenCalledExactlyOnceWith(0.425, 0);
        expect(base.stop).toHaveBeenCalledExactlyOnceWith(0.425);
        loop.stop();
    });

    it('launches ahead-of-lead anchored playback directly at anchorFrame with zero offset', () => {
        const base = source();
        context.createBufferSource.mockReturnValueOnce(base);
        context.currentTime = 0;
        context.baseLatency = 0.01;

        const loop = schedule({ trackId: 'track', buffer: pcm(), volume: 1, anchorFrame: 55 });
        expect(loop.startFrame).toBe(55);
        expect(base.start).toHaveBeenCalledExactlyOnceWith(0.055, 0);
        context.currentTime = 0.054;
        expect(loop.isSounding()).toBe(false);
        context.currentTime = 0.055;
        expect(loop.isSounding()).toBe(true);
        loop.stop();
    });

    it('treats anchorFrame 0 as a valid anchor rather than omitting it', () => {
        const base = source();
        context.createBufferSource.mockReturnValueOnce(base);
        context.currentTime = 0.05;
        context.baseLatency = 0.01;

        const loop = schedule({ trackId: 'track', buffer: pcm(), volume: 1, anchorFrame: 0 });
        expect(loop.startFrame).toBe(0);
        expect(base.start).toHaveBeenCalledExactlyOnceWith(0.07, 0.07);
        loop.stop();
    });

    it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
        'rejects invalid anchorFrame %s before connecting audio nodes',
        (anchorFrame) => {
            expect(() => schedule({ trackId: 'track', buffer: pcm(), volume: 1, anchorFrame })).toThrow(
                'The loop anchor frame must be a non-negative safe integer.'
            );
            expect(gain.connect).not.toHaveBeenCalled();
            expect(context.createBufferSource).not.toHaveBeenCalled();
        }
    );
});
