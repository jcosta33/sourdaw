import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { addClip, createTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';

import { midiStore } from '../../../stores/midiStore';
import { projectMidiClipPlayback } from '../../midiClipData/projectMidiClipPlayback';
import { restoreStrumOriginals } from '../restoreStrumOriginals';
import { strumNotes } from '../strumNotes';

type ClipPatch = {
    startBeat?: number;
    endBeat?: number;
    midiOffsetBeats?: number;
    loopEnabled?: boolean;
    loopLength?: number;
    loopOriginBeat?: number;
};

type Window = { startBeat: number; endBeat: number };

/** What playback sounds, pass by pass, outside the windows recorded takes sound. */
function playedSegments(coveredWindows: readonly Window[]) {
    const clip = trackStore.value?.tracks[0]?.clips[0];
    if (!clip) {
        throw new Error('Expected MIDI clip');
    }
    const played = projectMidiClipPlayback({
        notes: midiStore.value?.notesByClipId.c1 ?? [],
        controlChanges: [],
        clip,
    });
    return played.notes.filter(
        (segment) =>
            !coveredWindows.some(
                (window) => segment.startBeat >= window.startBeat && segment.startBeat < window.endBeat
            )
    );
}

/** The id of every note playback sounds. */
function soundingIds(coveredWindows: readonly Window[] = []): string[] {
    return playedSegments(coveredWindows)
        .map((segment) => segment.id)
        .toSorted();
}

/** Every strike, in note then time order; a continuation across the loop seam is not one. */
function strikes(coveredWindows: readonly Window[]) {
    return playedSegments(coveredWindows)
        .filter((segment) => !segment.beatsIntoNote)
        .toSorted((first, second) => first.id.localeCompare(second.id) || first.startBeat - second.startBeat);
}

function placeClip(patch: ClipPatch = {}): void {
    setTrackStoreState({ ...defaultTrackState, tracks: [createTrack({ id: 'track', kind: 'midi', name: 'MIDI' })] });
    if (addClip({ id: 'c1', trackId: 'track', startBeat: 8, endBeat: 24, name: 'Clip', type: 'midi' }) === null) {
        throw new Error('Expected MIDI clip');
    }
    const state = trackStore.value;
    if (!state) {
        throw new Error('Expected track state');
    }
    trackStore.set({
        ...state,
        tracks: state.tracks.map((track) => ({
            ...track,
            clips: track.clips.map((clip) => ({ ...clip, ...patch })),
        })),
    });
}

function note(id: string, pitch: number, startBeat: number) {
    return { id, pitch, startBeat, duration: 0.5, velocity: 90 };
}

function placeNotes(notes: ReturnType<typeof note>[]): string[] {
    midiStore.set({ notesByClipId: { c1: notes }, ccByClipId: {}, pitchBendByClipId: {} });
    return notes.map((entry) => entry.id);
}

function starts(): number[] {
    return (midiStore.value?.notesByClipId.c1 ?? []).map((entry) => entry.startBeat);
}

function beats(expected: readonly number[]): unknown[] {
    return expected.map((beat): unknown => expect.closeTo(beat, 9));
}

describe('strumNotes', () => {
    beforeEach(() => {
        placeClip();
    });

    afterEach(() => {
        midiStore.set({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        trackStore.set(structuredClone(defaultTrackState));
    });

    it('strums each chord from its own onset', () => {
        const ids = placeNotes([note('high', 67, 1), note('low', 60, 1), note('c', 62, 6), note('d', 69, 6)]);

        strumNotes('c1', ids, 0.1, 'up');

        expect(starts()).toEqual(beats([1.1, 1, 6, 6.1]));
    });

    it('delays the lower notes of each chord for a down strum', () => {
        const ids = placeNotes([note('high', 67, 1), note('low', 60, 1), note('c', 62, 6), note('d', 69, 6)]);

        strumNotes('c1', ids, 0.1, 'down');

        expect(starts()).toEqual(beats([1, 1.1, 6.1, 6]));
    });

    it('keeps every start before the end of an unlooped clip', () => {
        const ids = placeNotes([note('a', 60, 15.98), note('b', 64, 15.98)]);

        strumNotes('c1', ids, 0.04, 'up');

        expect(starts()).toEqual(beats([15.98, 15.99]));
    });

    it('measures a trimmed clip end from its content offset', () => {
        placeClip({ midiOffsetBeats: 4 });
        const ids = placeNotes([note('a', 60, 19.98), note('b', 64, 19.98), note('c', 60, 10), note('d', 64, 10)]);

        strumNotes('c1', ids, 0.04, 'up');

        expect(starts()).toEqual(beats([19.98, 19.99, 10, 10.04]));
    });

    it('stops at the loop seam of a looped clip', () => {
        placeClip({ loopEnabled: true, loopLength: 4 });
        const ids = placeNotes([note('a', 60, 3.98), note('b', 64, 3.98)]);

        strumNotes('c1', ids, 0.04, 'up');

        expect(starts()).toEqual(beats([3.98, 3.99]));
    });

    it('stops at the clip end of a looped clip shorter than its loop', () => {
        placeClip({ endBeat: 10, loopEnabled: true, loopLength: 4 });
        const ids = placeNotes([note('a', 60, 1.98), note('b', 64, 1.98)]);

        strumNotes('c1', ids, 0.04, 'up');

        expect(starts()).toEqual(beats([1.98, 1.99]));
    });

    it('stops at the next take window for base notes beside it', () => {
        const ids = placeNotes([note('a', 60, 3.98), note('b', 64, 3.98)]);

        strumNotes('c1', ids, 0.04, 'up', [{ startBeat: 12, endBeat: 16 }]);

        expect(starts()).toEqual(beats([3.98, 3.99]));
    });

    it.each([
        ['a trimmed anchored loop', { endBeat: 10, loopLength: 4, loopOriginBeat: 5, midiOffsetBeats: 3 }, 0.98, []],
        ['a loop anchored ahead of the clip', { endBeat: 10, loopLength: 4, loopOriginBeat: 13 }, 5.98, []],
        ['a last pass cut short by the clip end', { endBeat: 13, loopLength: 4 }, 0.98, []],
        ['a take window in a later pass', { endBeat: 20, loopLength: 4 }, 0.98, [{ startBeat: 17, endBeat: 20 }]],
    ])('keeps every note sounding in %s', (_name, patch, chordBeat, windows) => {
        placeClip({ ...patch, loopEnabled: true });
        const ids = placeNotes([note('a', 60, chordBeat), note('b', 64, chordBeat)]);
        const before = soundingIds(windows);

        strumNotes('c1', ids, 0.04, 'up', windows);

        expect(before).toContain('b');
        expect(soundingIds(windows)).toEqual(before);
        expect(starts()).toEqual(beats([chordBeat, chordBeat + 0.01]));
    });

    it('spreads a downbeat chord in full when the loop repeats a whole number of times', () => {
        placeClip({ endBeat: 8 + 3.3, loopEnabled: true, loopLength: 1.1 });
        const ids = placeNotes([note('a', 60, 0), note('b', 64, 0)]);
        const before = soundingIds();

        strumNotes('c1', ids, 0.04, 'up');

        expect(soundingIds()).toEqual(before);
        expect(starts()).toEqual(beats([0, 0.04]));
    });

    const third = 2 / 3;

    it.each([
        [
            'float noise puts the clip end on the chord',
            { startBeat: 0, endBeat: 14 / 3 },
            [third, third],
            [],
            [third, third + 0.04],
        ],
        [
            'float noise puts a take window on the chord',
            { startBeat: 0, endBeat: 16 },
            [third, third],
            [{ startBeat: 14 / 3, endBeat: 16 }],
            [third, third + 0.04],
        ],
        [
            'rows stored before the loop region wrap to the seam',
            { startBeat: 0, endBeat: 8, midiOffsetBeats: 1 },
            [0.98, 0.98],
            [],
            [0.98, 0.99],
        ],
        [
            'rows stored before the loop region wrap to a take window',
            { startBeat: 0, endBeat: 12, midiOffsetBeats: 1 },
            [0.48, 0.48],
            [{ startBeat: 3.5, endBeat: 4 }],
            [0.48, 0.49],
        ],
        [
            'a window boundary inside covered time stops nothing',
            { startBeat: 0, endBeat: 16 },
            [1.98, 1.98],
            [
                { startBeat: 4, endBeat: 6 },
                { startBeat: 6, endBeat: 8 },
            ],
            [1.98, 2.02],
        ],
        [
            'a clip end inside covered time stops nothing',
            { startBeat: 0, endBeat: 10 },
            [1.98, 1.98],
            [{ startBeat: 8, endBeat: 10 }],
            [1.98, 2.02],
        ],
        [
            'a later note of the chord has less room than its onset',
            { startBeat: 0, endBeat: 9.06 },
            [0.99, 1.02],
            [{ startBeat: 5, endBeat: 7 }],
            [0.99, 1.04],
        ],
    ])('keeps every strike when %s', (_name, patch, [low, high], windows, expected) => {
        placeClip({ ...patch, loopEnabled: true, loopLength: 4 });
        const ids = placeNotes([note('a', 60, low!), note('b', 64, high!)]);
        const before = strikes(windows);

        strumNotes('c1', ids, 0.04, 'up', windows);

        const after = strikes(windows);
        expect(starts()).toEqual(beats(expected));
        expect(after.map((strike) => strike.id)).toEqual(before.map((strike) => strike.id));
        const movedOutsideTheStrum = after.filter((strike, index) => {
            const lagBeats = strike.startBeat - (before[index]?.startBeat ?? Infinity);
            return lagBeats < -1e-9 || lagBeats > 0.04 + 1e-9;
        });
        expect(movedOutsideTheStrum).toEqual([]);
    });

    it('keeps a down strum before a cut, moving the lower note', () => {
        const ids = placeNotes([note('a', 60, 15.98), note('b', 64, 15.98)]);

        strumNotes('c1', ids, 0.04, 'down');

        expect(starts()).toEqual(beats([15.99, 15.98]));
    });

    it('restores and replays the exact starts', () => {
        const ids = placeNotes([note('a', 60, 15.98), note('b', 64, 15.98), note('c', 67, 2)]);
        const before = midiStore.value?.notesByClipId.c1;

        const originals = strumNotes('c1', ids, 0.04, 'up');
        const after = midiStore.value?.notesByClipId.c1;
        if (!originals) {
            throw new Error('Expected originals');
        }
        restoreStrumOriginals('c1', originals);
        expect(midiStore.value?.notesByClipId.c1).toEqual(before);
        strumNotes('c1', ids, 0.04, 'up');

        expect(midiStore.value?.notesByClipId.c1).toEqual(after);
    });

    it('changes nothing and reports null when every chord is a single note', () => {
        const ids = placeNotes([note('a', 60, 1), note('b', 64, 2)]);
        const before = midiStore.value?.notesByClipId.c1;

        expect(strumNotes('c1', ids, 0.04, 'up')).toBeNull();
        expect(midiStore.value?.notesByClipId.c1).toBe(before);
    });

    it('bails if less than 2 notes provided', () => {
        const ids = placeNotes([note('a', 60, 1)]);

        expect(strumNotes('c1', ids)).toBeNull();
    });
});
