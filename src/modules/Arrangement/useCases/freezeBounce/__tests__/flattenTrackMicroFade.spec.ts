import { beforeEach, describe, expect, it, vi } from 'vitest';

import { audioBufferCache } from '#/modules/AudioEngine/stores';
import { MICRO_FADE_SECONDS } from '#/utils/clipFadeScheduleClamp';

import { updateTrack } from '../../../repositories/track/updateTrack';
import { trackStore } from '../../../stores/trackStore';
import { flattenTrack } from '../flattenTrack';

const mocks = vi.hoisted(() => ({
    resolveEligibleClipWriteTarget: vi.fn(),
}));

vi.mock('../../../repositories/track/updateTrack', () => ({
    updateTrack: vi.fn(),
}));

vi.mock('../../../stores/resolveEligibleClipWriteTarget', () => ({
    resolveEligibleClipWriteTarget: mocks.resolveEligibleClipWriteTarget,
}));

function makeBuffer(samples: number[], sampleRate = 48000): AudioBuffer {
    const channel = Float32Array.from(samples);
    return {
        sampleRate,
        length: channel.length,
        duration: channel.length / sampleRate,
        numberOfChannels: 1,
        getChannelData: () => channel,
    } as unknown as AudioBuffer;
}

function makeFrozenTrack(bufferId: string, tailLengthSeconds: number, clipType: 'audio' | 'midi' = 'audio') {
    return {
        id: 't1',
        name: 'Synth',
        kind: clipType,
        color: '#ff0000',
        clips: [
            {
                id: 'c1',
                trackId: 't1',
                name: 'Source',
                startBeat: 2,
                endBeat: 6,
                type: clipType,
                muted: false,
                locked: false,
                gain: 1,
                fadeInBeats: 0,
                fadeOutBeats: 0,
                color: '',
            },
        ],
        freezeState: {
            status: 'frozen',
            frozenBufferId: bufferId,
            renderSettings: { tailLengthSeconds },
        },
    };
}

function getFlattenedClip(track: ReturnType<typeof makeFrozenTrack>): Record<string, unknown> {
    const updateCall = vi.mocked(updateTrack).mock.calls[0];
    if (!updateCall) {
        throw new Error('expected updateTrack to have been called');
    }
    const updated = updateCall[1](track as never);
    return updated.clips[0] as unknown as Record<string, unknown>;
}

describe('flattenTrack skipMicroFade flags', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.resolveEligibleClipWriteTarget.mockReturnValue({ status: 'eligible', trackId: 't1' });
        audioBufferCache.clear();
    });

    it('sets skipMicroFadeIn: true and skipMicroFadeOut: true when right edge is silent', () => {
        const buffer = makeBuffer([0, 0.5, 0.5, 0]);
        audioBufferCache.set('buf-silent-end', buffer);
        const track = makeFrozenTrack('buf-silent-end', 0);
        trackStore.set({ tracks: [track as never], selectedTrackId: null });

        expect(flattenTrack('t1')).toBe(true);
        const clip = getFlattenedClip(track);
        expect(clip.skipMicroFadeIn).toBe(true);
        expect(clip.skipMicroFadeOut).toBe(true);
    });

    it('sets skipMicroFadeOut: true when audio clip ends at endBeat with 3 ms linear fade-out residual', () => {
        const sampleRate = 48000;
        const length = 2000;
        const fadeFrames = Math.round(MICRO_FADE_SECONDS * sampleRate);
        const samples = Array.from({ length }, (_, index) => {
            const framesLeft = length - index;
            if (framesLeft <= fadeFrames) {
                return framesLeft / fadeFrames;
            }
            return 1;
        });
        audioBufferCache.set('buf-faded-end', makeBuffer(samples, sampleRate));
        const track = makeFrozenTrack('buf-faded-end', 0, 'audio');
        trackStore.set({ tracks: [track as never], selectedTrackId: null });

        expect(flattenTrack('t1')).toBe(true);
        const clip = getFlattenedClip(track);
        expect(clip.skipMicroFadeIn).toBe(true);
        expect(clip.skipMicroFadeOut).toBe(true);
    });

    it('sets skipMicroFadeIn: true and omits skipMicroFadeOut when right edge rings out', () => {
        audioBufferCache.set('buf-ringing', makeBuffer([0, 0.5, 0.5, 0.4]));
        const track = makeFrozenTrack('buf-ringing', 2, 'midi');
        trackStore.set({ tracks: [track as never], selectedTrackId: null });

        expect(flattenTrack('t1')).toBe(true);
        const clip = getFlattenedClip(track);
        expect(clip.skipMicroFadeIn).toBe(true);
        expect(Object.hasOwn(clip, 'skipMicroFadeOut')).toBe(false);
    });
});
