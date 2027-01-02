import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type Clip, defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';

import { midiStore } from '../../../stores/midiStore';
import { quantizeNotes } from '../quantizeNotes';

function makeClip(overrides: Partial<Clip> & Pick<Clip, 'id' | 'startBeat' | 'endBeat'>): Clip {
    return {
        trackId: 'track-1',
        name: overrides.id,
        type: 'midi',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#00aaff',
        locked: false,
        muted: false,
        ...overrides,
    };
}

function seedClipPlacement(clip: Clip): void {
    const track = {
        ...createTrack({ id: 'track-1', kind: 'midi', name: 'Track 1', withoutDefaultDevice: true }),
        clips: [clip],
    };
    trackStore.set({ ...defaultTrackState, tracks: [track] });
}

function note(id: string, startBeat: number) {
    return {
        id,
        pitch: 60,
        startBeat,
        duration: 0.25,
        velocity: 100,
    };
}

describe('quantizeNotes', () => {
    beforeEach(() => {
        trackStore.set(structuredClone(defaultTrackState));
        midiStore.set({
            notesByClipId: {
                clip1: [note('a', 0.11), note('b', 0.47)],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
    });

    afterEach(() => {
        trackStore.set(structuredClone(defaultTrackState));
    });

    it('should snap start beats to the grid', () => {
        quantizeNotes('clip1', 0.25);
        expect(midiStore.value?.notesByClipId.clip1?.map((node) => node.startBeat)).toEqual([0, 0.5]);
    });

    it('should snap only selected notes to the grid when noteIds is provided', () => {
        quantizeNotes('clip1', 0.25, 1, 0, ['b']);
        expect(midiStore.value?.notesByClipId.clip1?.map((node) => node.startBeat)).toEqual([0.11, 0.5]);
    });

    it('should not mutate when the clip or store is missing', () => {
        quantizeNotes('missing', 0.25);
        midiStore.set(null);
        quantizeNotes('clip1', 0.25);
        expect(midiStore.value).toBeNull();
    });

    it('swings the eighth-note "and" on a 1/8 grid, but not the same beat position on a 1/16 grid', () => {
        // A note on beat 0.5 is step index 1 (odd, offbeat) on a 1/8 grid (gridSize
        // 0.5), so swing delays it there. On a 1/16 grid (gridSize 0.25) the same
        // beat is step index 2 (even) — the start of the second sixteenth-pair, not
        // its offbeat — so it must stay put; the swung sixteenths on that grid are
        // 0.25 and 0.75 instead (see quantizeBeatToGrid and quantizeMidiNotes specs).
        const swing = 1;

        midiStore.set({
            notesByClipId: { clip1: [note('half', 0.5)] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        quantizeNotes('clip1', 0.5, 1, swing); // 1/8 grid
        const eighthGridStart = midiStore.value?.notesByClipId.clip1?.[0]?.startBeat;

        midiStore.set({
            notesByClipId: { clip1: [note('half', 0.5)] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        quantizeNotes('clip1', 0.25, 1, swing); // 1/16 grid
        const sixteenthGridStart = midiStore.value?.notesByClipId.clip1?.[0]?.startBeat;

        expect(eighthGridStart).toBeGreaterThan(0.5);
        expect(sixteenthGridStart).toBe(0.5);
    });

    it('should not swing beat 1 on a 1/16 grid, where it lands on an even grid step', () => {
        midiStore.set({
            notesByClipId: { clip1: [note('beat', 1)] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        quantizeNotes('clip1', 0.25, 1, 1); // beat 1 -> step 4 on a 0.25 grid, an even step (no swing)
        expect(midiStore.value?.notesByClipId.clip1?.[0]?.startBeat).toBe(1);
    });

    it('quantizes an unlooped clip placed at startBeat 5.37 onto the song grid', () => {
        seedClipPlacement(makeClip({ id: 'clip1', startBeat: 5.37, endBeat: 9.37 }));
        midiStore.set({
            notesByClipId: { clip1: [note('late', 0.65)] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });

        quantizeNotes('clip1', 0.25);

        expect(midiStore.value?.notesByClipId.clip1?.[0]?.startBeat).toBeCloseTo(0.63, 10);
    });

    it('quantizes a start-trimmed clip onto the song grid using its pre-trim origin', () => {
        seedClipPlacement(makeClip({ id: 'clip1', startBeat: 5.47, endBeat: 9.47, midiOffsetBeats: 0.1 }));
        midiStore.set({
            notesByClipId: { clip1: [note('late', 0.65)] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });

        quantizeNotes('clip1', 0.25);

        expect(midiStore.value?.notesByClipId.clip1?.[0]?.startBeat).toBeCloseTo(0.63, 10);
    });

    it('quantizes an anchored looped clip trimmed past a whole loop on a non-integer loop length', () => {
        seedClipPlacement(
            makeClip({
                id: 'clip1',
                startBeat: 9.87,
                endBeat: 16.87,
                midiOffsetBeats: 1,
                loopEnabled: true,
                loopLength: 3.5,
                loopOriginBeat: 5.37,
            })
        );
        midiStore.set({
            // Origin is 12.37; stored -3.35 plays at song beat 9.02 and snaps to 9.00 (-3.37).
            notesByClipId: { clip1: [note('late', -3.35)] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });

        quantizeNotes('clip1', 0.25);

        expect(midiStore.value?.notesByClipId.clip1?.[0]?.startBeat).toBeCloseTo(-3.37, 10);
    });
});
