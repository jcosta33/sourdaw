import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { addClip, createTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';

import { midiStore } from '../../../stores/midiStore';
import { restoreStrumOriginals } from '../restoreStrumOriginals';
import { strumNotes } from '../strumNotes';

type ClipPatch = { endBeat?: number; midiOffsetBeats?: number; loopEnabled?: boolean; loopLength?: number };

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
