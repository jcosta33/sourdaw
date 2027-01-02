import { describe, expect, it } from 'vitest';

import { sliceClipFades } from '#/utils/sliceClipFades';

import { type TempoTimeline } from '../../../models/TempoTimeline';
import { type Clip } from '../../../models/Track';
import { applySlicedClipFades } from '../applySlicedClipFades';

const flatTimeline: TempoTimeline = {
    secondsAtBeat: (beat) => beat * 0.5, // 120 BPM
    beatAtSeconds: (seconds) => seconds * 2,
    tempoAtBeat: () => 120,
};

// 120 BPM on [0, 4) (0..2 s), 60 BPM on [4, 8] (2..6 s)
const steppedTimeline: TempoTimeline = {
    secondsAtBeat: (beat) => (beat <= 4 ? beat * 0.5 : 2 + (beat - 4)),
    beatAtSeconds: (seconds) => (seconds <= 2 ? seconds * 2 : 4 + (seconds - 2)),
    tempoAtBeat: (beat) => (beat < 4 ? 120 : 60),
};

function makeAudioClip(overrides: Partial<Clip> = {}): Clip {
    return {
        id: 'clip-1',
        trackId: 'track-1',
        name: 'Audio',
        startBeat: 0,
        endBeat: 10,
        type: 'audio',
        audioBufferId: 'buf-1',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '',
        locked: false,
        muted: false,
        ...overrides,
    };
}

describe('sliceClipFades', () => {
    it('preserves continuous level when splitting inside an unclamped fade-out', () => {
        // Fade-out spans [6, 10] (4 beats). Split at beat 8 (midpoint of fade -> gain 0.5).
        const clip = makeAudioClip({ startBeat: 0, endBeat: 10, fadeOutBeats: 4 });

        const left = sliceClipFades(clip, 0, 8, flatTimeline);
        const right = sliceClipFades(clip, 8, 10, flatTimeline);

        expect(left.fadeInBeats).toBe(0);
        expect(left.fadeOutBeats).toBeCloseTo(2, 10);
        expect(Object.hasOwn(left, 'fadeOutStartGain')).toBe(false);
        expect(left.fadeOutEndGain).toBeCloseTo(0.5, 10);

        expect(right.fadeInBeats).toBe(0);
        expect(right.fadeOutBeats).toBeCloseTo(2, 10);
        expect(right.fadeOutStartGain).toBeCloseTo(0.5, 10);
        expect(Object.hasOwn(right, 'fadeOutEndGain')).toBe(false);
    });

    it('matches the half-duration clamp when splitting inside an over-half fade-out', () => {
        // Uncut clip [0, 10] has fadeOutBeats: 8, clamped at runtime to [5, 10].
        // Split at beat 7 -> 2/5 through effective fade-out -> gain 0.6.
        const clip = makeAudioClip({ startBeat: 0, endBeat: 10, fadeOutBeats: 8 });

        const left = sliceClipFades(clip, 0, 7, flatTimeline);
        const right = sliceClipFades(clip, 7, 10, flatTimeline);

        expect(left.fadeOutBeats).toBeCloseTo(2, 10);
        expect(left.fadeOutEndGain).toBeCloseTo(0.6, 10);
        expect(right.fadeOutBeats).toBeCloseTo(3, 10);
        expect(right.fadeOutStartGain).toBeCloseTo(0.6, 10);
        expect(Object.hasOwn(right, 'fadeOutEndGain')).toBe(false);
    });

    it('preserves continuous level when splitting inside a fade-in', () => {
        // Fade-in spans [0, 4]. Split at beat 2 -> gain 0.5.
        const clip = makeAudioClip({ startBeat: 0, endBeat: 10, fadeInBeats: 4 });

        const left = sliceClipFades(clip, 0, 2, flatTimeline);
        const right = sliceClipFades(clip, 2, 10, flatTimeline);

        expect(left.fadeInBeats).toBeCloseTo(2, 10);
        expect(Object.hasOwn(left, 'fadeInStartGain')).toBe(false);
        expect(left.fadeInEndGain).toBeCloseTo(0.5, 10);
        expect(left.fadeOutBeats).toBe(0);

        expect(right.fadeInBeats).toBeCloseTo(2, 10);
        expect(right.fadeInStartGain).toBeCloseTo(0.5, 10);
        expect(Object.hasOwn(right, 'fadeInEndGain')).toBe(false);
        expect(right.fadeOutBeats).toBe(0);
    });

    it('handles repeated splits inside a fade-out without losing either endpoint', () => {
        // Original [0, 10] fadeOut=4 ([6, 10]), first cut at 8, second cut on right [8, 10] at 9.
        const right1 = makeAudioClip({
            startBeat: 8,
            endBeat: 10,
            fadeOutBeats: 2,
            fadeOutStartGain: 0.5,
        });

        const mid = sliceClipFades(right1, 8, 9, flatTimeline);
        const tail = sliceClipFades(right1, 9, 10, flatTimeline);

        expect(mid.fadeOutBeats).toBeCloseTo(1, 10);
        expect(mid.fadeOutStartGain).toBeCloseTo(0.5, 10);
        expect(mid.fadeOutEndGain).toBeCloseTo(0.25, 10);

        expect(tail.fadeOutBeats).toBeCloseTo(1, 10);
        expect(tail.fadeOutStartGain).toBeCloseTo(0.25, 10);
        expect(Object.hasOwn(tail, 'fadeOutEndGain')).toBe(false);
    });

    it('handles repeated splits inside a fade-in without re-clamping past half duration', () => {
        const left1 = makeAudioClip({
            startBeat: 0,
            endBeat: 3,
            fadeInBeats: 3,
            fadeInEndGain: 0.6,
        });

        const head = sliceClipFades(left1, 0, 1, flatTimeline);
        const mid = sliceClipFades(left1, 1, 3, flatTimeline);

        expect(head.fadeInBeats).toBeCloseTo(1, 10);
        expect(Object.hasOwn(head, 'fadeInStartGain')).toBe(false);
        expect(head.fadeInEndGain).toBeCloseTo(0.2, 10);

        expect(mid.fadeInBeats).toBeCloseTo(2, 10);
        expect(mid.fadeInStartGain).toBeCloseTo(0.2, 10);
        expect(mid.fadeInEndGain).toBeCloseTo(0.6, 10);
    });

    it('retains fadeInEndGain: 1 and fadeOutStartGain: 1 when surviving outer fade exceeds half the shortened piece', () => {
        const clip = makeAudioClip({ startBeat: 0, endBeat: 10, fadeInBeats: 5, fadeOutBeats: 5 });

        // Cut at beat 5: left has fadeIn=5 covering 100% of [0, 5]; right has fadeOut=5 covering 100% of [5, 10].
        const left = sliceClipFades(clip, 0, 5, flatTimeline);
        const right = sliceClipFades(clip, 5, 10, flatTimeline);

        expect(left.fadeInBeats).toBe(5);
        expect(left.fadeInEndGain).toBe(1);
        expect(left.fadeOutBeats).toBe(0);

        expect(right.fadeInBeats).toBe(0);
        expect(right.fadeOutBeats).toBe(5);
        expect(right.fadeOutStartGain).toBe(1);
    });

    it('interpolates in integrated seconds across a tempo change', () => {
        // Clip [0, 10] with steppedTimeline: [0, 4] = 2s, [4, 8] = 4s, [8, 10] = 2s (total 8s, half = 4s).
        // fadeInBeats = 5 -> seconds [0, 3] (<= 4s half, unclamped).
        // Cut at beat 4 (second 2) -> gain = 2 / 3 (not 4 / 5 = 0.8).
        const fadeInClip = makeAudioClip({ startBeat: 0, endBeat: 10, fadeInBeats: 5 });
        const left = sliceClipFades(fadeInClip, 0, 4, steppedTimeline);
        const right = sliceClipFades(fadeInClip, 4, 10, steppedTimeline);

        expect(left.fadeInBeats).toBeCloseTo(4, 10);
        expect(left.fadeInEndGain).toBeCloseTo(2 / 3, 10);
        expect(right.fadeInBeats).toBeCloseTo(1, 10);
        expect(right.fadeInStartGain).toBeCloseTo(2 / 3, 10);
    });

    it('emits zero partial endpoint keys for a normal split outside all fades', () => {
        const clip = makeAudioClip({ startBeat: 0, endBeat: 10, fadeInBeats: 1, fadeOutBeats: 1 });

        const left = sliceClipFades(clip, 0, 5, flatTimeline);
        const right = sliceClipFades(clip, 5, 10, flatTimeline);

        expect(left).toEqual({ fadeInBeats: 1, fadeOutBeats: 0 });
        expect(right).toEqual({ fadeInBeats: 0, fadeOutBeats: 1 });
    });

    it('keeps cut-edge zero fades and no partial keys for MIDI clips', () => {
        const clip: Clip = {
            ...makeAudioClip({ startBeat: 0, endBeat: 10, fadeInBeats: 4, fadeOutBeats: 4 }),
            type: 'midi',
        };

        const left = sliceClipFades(clip, 0, 2, flatTimeline);
        const right = sliceClipFades(clip, 2, 10, flatTimeline);

        expect(left).toEqual({ fadeInBeats: 4, fadeOutBeats: 0 });
        expect(right).toEqual({ fadeInBeats: 0, fadeOutBeats: 4 });
    });

    it('applySlicedClipFades removes stale partial keys from the target clip', () => {
        const stale = makeAudioClip({
            startBeat: 0,
            endBeat: 10,
            fadeInBeats: 1,
            fadeOutBeats: 1,
            fadeInStartGain: 0.2,
            fadeInEndGain: 0.8,
            fadeOutStartGain: 0.7,
            fadeOutEndGain: 0.3,
        });
        const cleanSource = makeAudioClip({ startBeat: 0, endBeat: 10, fadeInBeats: 1, fadeOutBeats: 1 });

        const applied = applySlicedClipFades(stale, cleanSource, { startBeat: 0, endBeat: 5 }, flatTimeline);

        expect(applied.fadeInBeats).toBe(1);
        expect(applied.fadeOutBeats).toBe(0);
        expect(Object.hasOwn(applied, 'fadeInStartGain')).toBe(false);
        expect(Object.hasOwn(applied, 'fadeInEndGain')).toBe(false);
        expect(Object.hasOwn(applied, 'fadeOutStartGain')).toBe(false);
        expect(Object.hasOwn(applied, 'fadeOutEndGain')).toBe(false);
    });

    it('interpolates clamped overlapping partial fade-out start gain to match live and offline', () => {
        // Clip [0, 4] at 120 BPM with partial fade-in [0, 3] ending at 0.5 and raw fade-out [2, 4] (1 -> 0).
        // Fade-out is clamped to [3, 4], so its effective ramp is 0.5 -> 0 over [3, 4]; splitting at 3.5 yields 0.25.
        const clip = makeAudioClip({
            startBeat: 0,
            endBeat: 4,
            fadeInBeats: 3,
            fadeInEndGain: 0.5,
            fadeOutBeats: 2,
        });

        const left = sliceClipFades(clip, 0, 3.5, flatTimeline);
        const right = sliceClipFades(clip, 3.5, 4, flatTimeline);

        expect(left.fadeOutBeats).toBeCloseTo(0.5, 10);
        expect(left.fadeOutStartGain).toBeCloseTo(0.5, 10);
        expect(left.fadeOutEndGain).toBeCloseTo(0.25, 10);

        expect(right.fadeOutBeats).toBeCloseTo(0.5, 10);
        expect(right.fadeOutStartGain).toBeCloseTo(0.25, 10);
        expect(Object.hasOwn(right, 'fadeOutEndGain')).toBe(false);
    });
});
