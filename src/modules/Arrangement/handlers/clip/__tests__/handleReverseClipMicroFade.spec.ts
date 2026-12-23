import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';

import { normalizeTrack, type Clip } from '../../../models/Track';
import { trackStore } from '../../../stores/trackStore';
import { handleRestoreReversedClip } from '../handleRestoreReversedClip';
import { handleReverseClip } from '../handleReverseClip';

vi.mock('#/modules/AudioEngine/useCases', async (original) => ({
    ...(await original<typeof import('#/modules/AudioEngine/useCases')>()),
    getCachedAudioBuffer: vi.fn(),
}));

vi.mock('#/modules/Knead/useCases', async (original) => ({
    ...(await original<typeof import('#/modules/Knead/useCases')>()),
    captureClipPitchAnalysis: vi.fn(() => ({})),
    restoreClipPitchAnalysis: vi.fn(),
}));

function makeAudioClip(overrides: Partial<Clip> = {}): Clip {
    return {
        id: 'clip-1',
        trackId: 'track-1',
        name: 'Clip',
        startBeat: 0,
        endBeat: 4,
        type: 'audio',
        audioBufferId: 'buf-orig',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '',
        locked: false,
        muted: false,
        ...overrides,
    };
}

function setTrackWithClip(clip: Clip) {
    const track = normalizeTrack({ id: 'track-1', name: 'Audio', kind: 'audio', clips: [clip] });
    trackStore.set({ tracks: [track], selectedTrackId: 'track-1' });
}

describe('handleReverseClip / handleRestoreReversedClip skipMicroFadeCapture', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(getCachedAudioBuffer).mockReturnValue({ length: 96000, sampleRate: 48000 } as AudioBuffer);
    });

    it('omits skipMicroFadeCapture on unflagged clips', () => {
        setTrackWithClip(makeAudioClip());
        const described = handleReverseClip.describe({
            type: 'reverseClip',
            payload: { clipId: 'clip-1', reversedBufferId: 'buf-rev' },
        });
        expect(described.inverseAction?.type).toBe('restoreReversedClip');
        if (
            described.inverseAction?.type !== 'restoreReversedClip' ||
            described.redoAction?.type !== 'restoreReversedClip'
        ) {
            throw new Error('expected restoreReversedClip inverse and redo');
        }
        expect(Object.hasOwn(described.inverseAction.payload, 'skipMicroFadeCapture')).toBe(false);
        expect(Object.hasOwn(described.redoAction.payload, 'skipMicroFadeCapture')).toBe(false);
    });

    it('swaps skipMicroFadeCapture forward and restores original flags on undo', () => {
        setTrackWithClip(makeAudioClip({ skipMicroFadeIn: true }));
        const described = handleReverseClip.describe({
            type: 'reverseClip',
            payload: { clipId: 'clip-1', reversedBufferId: 'buf-rev' },
        });
        if (
            described.inverseAction?.type !== 'restoreReversedClip' ||
            described.redoAction?.type !== 'restoreReversedClip'
        ) {
            throw new Error('expected restoreReversedClip inverse and redo');
        }
        expect(described.inverseAction.payload.skipMicroFadeCapture).toEqual({ in: true, out: false });
        expect(described.redoAction.payload.skipMicroFadeCapture).toEqual({ in: false, out: true });

        expect(handleRestoreReversedClip.execute(described.redoAction)).toEqual({ status: 'written' });
        const afterRedo = trackStore.value!.tracks[0]!.clips[0]!;
        expect(Object.hasOwn(afterRedo, 'skipMicroFadeIn')).toBe(false);
        expect(afterRedo.skipMicroFadeOut).toBe(true);

        expect(handleRestoreReversedClip.execute(described.inverseAction)).toEqual({ status: 'written' });
        const afterUndo = trackStore.value!.tracks[0]!.clips[0]!;
        expect(afterUndo.skipMicroFadeIn).toBe(true);
        expect(Object.hasOwn(afterUndo, 'skipMicroFadeOut')).toBe(false);
    });

    it('swaps partialFadeCapture forward and restores original partial endpoints on undo', () => {
        setTrackWithClip(
            makeAudioClip({
                fadeInBeats: 2,
                fadeOutBeats: 1,
                fadeInStartGain: 0.2,
                fadeInEndGain: 0.7,
                fadeOutStartGain: 0.8,
            })
        );
        const described = handleReverseClip.describe({
            type: 'reverseClip',
            payload: { clipId: 'clip-1', reversedBufferId: 'buf-rev' },
        });
        if (
            described.inverseAction?.type !== 'restoreReversedClip' ||
            described.redoAction?.type !== 'restoreReversedClip'
        ) {
            throw new Error('expected restoreReversedClip inverse and redo');
        }
        expect(described.inverseAction.payload.partialFadeCapture).toEqual({
            fadeInStartGain: 0.2,
            fadeInEndGain: 0.7,
            fadeOutStartGain: 0.8,
        });
        expect(described.redoAction.payload.partialFadeCapture).toEqual({
            fadeInEndGain: 0.8,
            fadeOutStartGain: 0.7,
            fadeOutEndGain: 0.2,
        });

        expect(handleRestoreReversedClip.execute(described.redoAction)).toEqual({ status: 'written' });
        const afterRedo = trackStore.value!.tracks[0]!.clips[0]!;
        expect(Object.hasOwn(afterRedo, 'fadeInStartGain')).toBe(false);
        expect(afterRedo.fadeInEndGain).toBe(0.8);
        expect(afterRedo.fadeOutStartGain).toBe(0.7);
        expect(afterRedo.fadeOutEndGain).toBe(0.2);

        expect(handleRestoreReversedClip.execute(described.inverseAction)).toEqual({ status: 'written' });
        const afterUndo = trackStore.value!.tracks[0]!.clips[0]!;
        expect(afterUndo.fadeInStartGain).toBe(0.2);
        expect(afterUndo.fadeInEndGain).toBe(0.7);
        expect(afterUndo.fadeOutStartGain).toBe(0.8);
        expect(Object.hasOwn(afterUndo, 'fadeOutEndGain')).toBe(false);
    });
});
