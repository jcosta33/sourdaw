import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type Clip, defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { defaultMidiStoreState, midiStore } from '#/modules/MIDI/stores';
import { getNotesForClip, projectClipControllerEvents, projectMidiClipPlayback } from '#/modules/MIDI/useCases';
import { midiFragmentWindowEntry } from '#/utils/clipLoopOrigin';

import { handleSlipClipContent } from '../../../handlers/clip/handleSlipClipContent';
import { createTrack } from '../../../models/Track';
import { slipClipContent } from '../slipClipContent';
import { splitClip } from '../splitClip';
import { trimClipStart } from '../trimClipStart';

/**
 * Trimming a clip's left edge hides its head; it never moves the material that
 * stays. A MIDI note plays at `clip.startBeat - midiOffsetBeats + note.startBeat`
 * (the renderer's `note.startBeat - midiOffset`, the recorder's
 * `clipMediaOrigin`), so a trim that advances `startBeat` must advance
 * `midiOffsetBeats` by the same amount or every surviving note plays late by the
 * trim distance. The audio case is the control: its media origin already holds.
 */

function clip(id: string, trackId: string, type: Clip['type']): Clip {
    return {
        id,
        trackId,
        name: id,
        startBeat: 0,
        endBeat: 8,
        type,
        audioOffsetBeats: 0,
        midiOffsetBeats: 0,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '',
        locked: false,
        muted: false,
    };
}

function readClip(clipId: string): Clip {
    const found = trackStore.value?.tracks.flatMap((track) => track.clips).find((candidate) => candidate.id === clipId);
    if (!found) {
        throw new Error(`Expected clip ${clipId} in the track store`);
    }
    return found;
}

/** The absolute beat a note written at clip-relative beat 0 sounds on. */
function midiMediaOrigin(target: Clip): number {
    return target.startBeat - (target.midiOffsetBeats ?? 0);
}

function audioMediaOrigin(target: Clip): number {
    return target.startBeat - (target.audioOffsetBeats ?? 0);
}

describe('trimClipStart keeps the surviving material where it was', () => {
    beforeEach(() => {
        const keys = createTrack({ id: 't-keys', name: 'Keys', kind: 'midi', withoutDefaultDevice: true });
        const vocal = createTrack({ id: 't-vocal', name: 'Vocal', kind: 'audio' });
        trackStore.set({
            ...defaultTrackState,
            tracks: [
                { ...keys, clips: [clip('c-keys', 't-keys', 'midi')] },
                { ...vocal, clips: [clip('c-vocal', 't-vocal', 'audio')] },
            ],
        });
    });

    afterEach(() => {
        trackStore.set(structuredClone(defaultTrackState));
    });

    it('control: an audio clip trimmed by two beats keeps its audio at the same timeline position', () => {
        expect(trimClipStart('c-vocal', 2)).toBe(true);

        const trimmed = readClip('c-vocal');
        expect(trimmed.startBeat).toBe(2);
        expect(audioMediaOrigin(trimmed)).toBe(0);
    });

    it('a MIDI clip trimmed by two beats keeps its notes at the same timeline position', () => {
        expect(trimClipStart('c-keys', 2)).toBe(true);

        const trimmed = readClip('c-keys');
        expect(trimmed.startBeat).toBe(2);
        expect(midiMediaOrigin(trimmed)).toBe(0);
    });
});

describe('trimClipStart refuses a MIDI clip it cannot plan', () => {
    afterEach(() => {
        trackStore.set(structuredClone(defaultTrackState));
    });

    it('writes nothing when the stored offset is not finite', () => {
        const keys = createTrack({ id: 't-keys', name: 'Keys', kind: 'midi', withoutDefaultDevice: true });
        const corrupted = { ...clip('c-keys', 't-keys', 'midi'), midiOffsetBeats: Number.POSITIVE_INFINITY };
        trackStore.set({ ...defaultTrackState, tracks: [{ ...keys, clips: [corrupted] }] });

        expect(trimClipStart('c-keys', 2)).toBe(false);

        const untouched = readClip('c-keys');
        expect(untouched.startBeat).toBe(0);
        expect(untouched.midiOffsetBeats).toBe(Number.POSITIVE_INFINITY);
    });
});

describe('trimClipStart keeps a looped MIDI clip inside its loop', () => {
    /** The scheduler reads a looped clip's notes at `note.startBeat - midiOffsetBeats` wrapped by the loop length. */
    function loopedClip(id: string, trackId: string, startBeat: number, endBeat: number): Clip {
        return { ...clip(id, trackId, 'midi'), startBeat, endBeat, loopEnabled: true, loopLength: 8 };
    }

    function seed(clips: Clip[]): void {
        const keys = createTrack({ id: 't-keys', name: 'Keys', kind: 'midi', withoutDefaultDevice: true });
        trackStore.set({
            ...defaultTrackState,
            tracks: [{ ...keys, clips }],
        });
    }

    afterEach(() => {
        trackStore.set(structuredClone(defaultTrackState));
        midiStore.set(structuredClone(defaultMidiStoreState));
    });

    it('control: trimming within the loop keeps the media origin like an unlooped clip', () => {
        seed([loopedClip('c-keys', 't-keys', 0, 16)]);

        expect(trimClipStart('c-keys', 2)).toBe(true);

        const trimmed = readClip('c-keys');
        expect(trimmed.startBeat).toBe(2);
        expect(trimmed.midiOffsetBeats).toBe(2);
    });

    it('trimming past one loop length keeps the advanced offset', () => {
        seed([loopedClip('c-keys', 't-keys', 0, 16)]);

        expect(trimClipStart('c-keys', 10)).toBe(true);

        const trimmed = readClip('c-keys');
        expect(trimmed.startBeat).toBe(10);
        expect(trimmed.midiOffsetBeats).toBe(10);
    });

    it('revealing space before a looped clip keeps the offset inside the loop at the same phase', () => {
        seed([loopedClip('c-keys', 't-keys', 4, 12)]);

        expect(trimClipStart('c-keys', 2)).toBe(true);

        const trimmed = readClip('c-keys');
        expect(trimmed.startBeat).toBe(2);
        // The naive advance stores -2, whose raw relatives make the scheduler drop the
        // loop's head notes (relative `>= loopLength`) at every iteration; the wrapped
        // figure carries the same phase without the drop.
        expect(trimmed.midiOffsetBeats).toBe(6);
    });

    it('moving the offset with the wrap shifts the stored notes by the same distance', () => {
        seed([loopedClip('c-keys', 't-keys', 4, 12)]);
        midiStore.set({
            ...defaultMidiStoreState,
            notesByClipId: { 'c-keys': [{ id: 'n-beat-8', pitch: 60, startBeat: 4, duration: 0.25, velocity: 100 }] },
        });

        expect(trimClipStart('c-keys', 2)).toBe(true);

        // The wrap moved the offset up by one loop, so the note's media figure moves
        // up with it: `note.startBeat - midiOffsetBeats` stays the raw advance's
        // relative (4 - (-2) = 6) instead of drifting to the wrapped -2.
        expect(readClip('c-keys').midiOffsetBeats).toBe(6);
        expect(getNotesForClip('c-keys').map((note) => note.startBeat)).toEqual([12]);

        expect(trimClipStart('c-keys', 6)).toBe(true);

        // Advancing keeps the raw figure and moves no row, so the note stays at media 12,
        // still 2 past the offset.
        expect(readClip('c-keys').midiOffsetBeats).toBe(10);
        expect(getNotesForClip('c-keys').map((note) => note.startBeat)).toEqual([12]);
    });

    const LOOP = 4;

    function seedFourBeatLoop(): void {
        seed([
            {
                ...clip('c-keys', 't-keys', 'midi'),
                startBeat: 4,
                endBeat: 18,
                loopEnabled: true,
                loopLength: LOOP,
                loopOriginBeat: 4,
            },
        ]);
        midiStore.set({
            ...defaultMidiStoreState,
            notesByClipId: {
                'c-keys': [0, 1, 2, 3].map((beat) => ({
                    id: `n-${String(beat)}`,
                    pitch: 60 + beat,
                    startBeat: beat,
                    duration: 0.5,
                    velocity: 100,
                })),
            },
            ccByClipId: { 'c-keys': [{ id: 'cc-64', controller: 64, value: 127, beat: 1, channel: 0 }] },
        });
    }

    /** The same clip as the offset wrapped into the loop stored it: rows moved down by the whole loops. */
    function rewriteAsWrapped(): void {
        const trimmed = readClip('c-keys');
        const offset = trimmed.midiOffsetBeats ?? 0;
        const wholeLoops = Math.floor(offset / LOOP) * LOOP;
        const state = midiStore.value ?? defaultMidiStoreState;
        seed([{ ...trimmed, midiOffsetBeats: offset - wholeLoops }]);
        midiStore.set({
            ...state,
            notesByClipId: {
                'c-keys': getNotesForClip('c-keys').map((note) => ({
                    ...note,
                    startBeat: note.startBeat - wholeLoops,
                })),
            },
            ccByClipId: {
                'c-keys': (state.ccByClipId['c-keys'] ?? []).map((row) => ({
                    ...row,
                    beat: row.beat - wholeLoops,
                })),
            },
        });
    }

    function played(clipId: string) {
        const playback = projectMidiClipPlayback({
            notes: getNotesForClip(clipId),
            controlChanges: midiStore.value?.ccByClipId[clipId] ?? [],
            clip: readClip(clipId),
        });
        return {
            notes: playback.notes.map(({ pitch, startBeat, duration }) => [pitch, startBeat, duration]),
            controllers: playback.controlChanges.map(({ value, beat }) => [value, beat]),
        };
    }

    describe.each([8, 12, 13])('a start trimmed by a loop or more, to beat %d', (newStartBeat) => {
        /** A fragment's offset read against the rows it keeps, which is all playback sees of it. */
        function fragmentReading(cutBeat: number) {
            const entry = midiFragmentWindowEntry(readClip('c-keys'), cutBeat, cutBeat);
            const notes = projectMidiClipPlayback({
                notes: getNotesForClip('c-keys'),
                controlChanges: [],
                clip: { ...readClip('c-keys'), ...entry, startBeat: cutBeat },
            }).notes;
            return notes.map(({ pitch, startBeat }) => [pitch, startBeat]);
        }

        function splitPlayback() {
            const rightClipId = splitClip('c-keys', 15, 'c-right');
            expect(rightClipId).toBe('c-right');
            return [played('c-keys'), played('c-right')];
        }

        afterEach(() => {
            midiStore.set(structuredClone(defaultMidiStoreState));
        });

        it('keeps the advanced offset and moves no row', () => {
            seedFourBeatLoop();

            expect(trimClipStart('c-keys', newStartBeat)).toBe(true);

            expect(readClip('c-keys').midiOffsetBeats).toBe(newStartBeat - 4);
            expect(getNotesForClip('c-keys').map((note) => note.startBeat)).toEqual([0, 1, 2, 3]);
            expect((midiStore.value?.ccByClipId['c-keys'] ?? []).map((row) => row.beat)).toEqual([1]);
        });

        it('plays, fragments and splits as the wrapped figure did', () => {
            seedFourBeatLoop();
            trimClipStart('c-keys', newStartBeat);
            const raw = { played: played('c-keys'), fragment: fragmentReading(15), split: splitPlayback() };

            seedFourBeatLoop();
            trimClipStart('c-keys', newStartBeat);
            rewriteAsWrapped();
            const wrapped = { played: played('c-keys'), fragment: fragmentReading(15), split: splitPlayback() };

            expect(raw.played.notes).toHaveLength(18 - newStartBeat);
            expect(raw).toEqual(wrapped);
        });
    });

    describe.each([
        { seedOffset: 0, trimBeats: 0 },
        { seedOffset: 0, trimBeats: 1 },
        { seedOffset: 0, trimBeats: 4 },
        { seedOffset: 0, trimBeats: 5 },
        { seedOffset: 0, trimBeats: 9 },
        // Past the loop by its offset, though the trim itself passed none of it.
        { seedOffset: 3, trimBeats: 2 },
    ])('a slip from offset $seedOffset after a start trim of $trimBeats beats', ({ seedOffset, trimBeats }) => {
        function trimmed(): void {
            seedFourBeatLoop();
            seed([{ ...readClip('c-keys'), midiOffsetBeats: seedOffset }]);
            let applied = true;
            if (trimBeats > 0) {
                applied = trimClipStart('c-keys', 4 + trimBeats);
            }
            expect(applied).toBe(true);
        }

        function storedOffset(): number {
            return readClip('c-keys').midiOffsetBeats ?? 0;
        }

        /** The slip as a clip holding the wrapped figure always took it: the phase stored, rows lifted to a raise. */
        function slipWrappedFigure(deltaBeats: number): void {
            rewriteAsWrapped();
            const target = storedOffset() + deltaBeats;
            const phase = ((target % LOOP) + LOOP) % LOOP;
            const lift = Math.max(0, phase - target);
            const state = midiStore.value ?? defaultMidiStoreState;
            seed([{ ...readClip('c-keys'), midiOffsetBeats: phase }]);
            midiStore.set({
                ...state,
                notesByClipId: {
                    'c-keys': getNotesForClip('c-keys').map((note) => ({ ...note, startBeat: note.startBeat + lift })),
                },
                ccByClipId: {
                    'c-keys': (state.ccByClipId['c-keys'] ?? []).map((row) => ({ ...row, beat: row.beat + lift })),
                },
            });
        }

        function slipBy(deltaBeats: number): void {
            expect(slipClipContent('c-keys', 'midi', storedOffset() + deltaBeats)).toBe(true);
        }

        function snapshot() {
            return {
                offset: storedOffset(),
                notes: structuredClone(getNotesForClip('c-keys')),
                controllers: structuredClone(midiStore.value?.ccByClipId['c-keys'] ?? []),
            };
        }

        afterEach(() => {
            midiStore.set(structuredClone(defaultMidiStoreState));
        });

        it.each([-5, -1, 0, 1, 5])('by %d plays what the wrapped figure played', (deltaBeats) => {
            trimmed();
            slipWrappedFigure(deltaBeats);
            const expected = played('c-keys');

            trimmed();
            slipBy(deltaBeats);
            expect(played('c-keys')).toEqual(expected);

            trimmed();
            rewriteAsWrapped();
            slipBy(deltaBeats);
            expect(played('c-keys')).toEqual(expected);
        });

        it.each([-5, -1, 1, 5])('by %d is undone and redone exactly', (deltaBeats) => {
            trimmed();
            const before = snapshot();
            const action = {
                type: 'slipClipContent',
                payload: { clipId: 'c-keys', clipType: 'midi', offset: storedOffset() + deltaBeats },
            } as const;
            const { inverseAction, redoAction } = handleSlipClipContent.describe(action);
            if (inverseAction?.type !== 'slipClipContent' || redoAction?.type !== 'slipClipContent') {
                throw new Error('Expected a slip inverse and redo');
            }

            expect(handleSlipClipContent.execute(action)).toEqual({ status: 'written' });
            const after = snapshot();
            expect(handleSlipClipContent.execute(inverseAction)).toEqual({ status: 'written' });
            expect(snapshot()).toEqual(before);
            expect(handleSlipClipContent.execute(redoAction)).toEqual({ status: 'written' });
            expect(snapshot()).toEqual(after);
        });
    });

    it('a slip counts an offset a rounding step short of a loop as the whole loop', () => {
        seed([
            {
                ...clip('c-keys', 't-keys', 'midi'),
                startBeat: 7.9999999999,
                endBeat: 18,
                midiOffsetBeats: 3.9999999999,
                loopEnabled: true,
                loopLength: LOOP,
                loopOriginBeat: 4,
            },
        ]);

        expect(slipClipContent('c-keys', 'midi', 4.9999999999)).toBe(true);

        expect(readClip('c-keys').midiOffsetBeats).toBeCloseTo(4.9999999999, 8);
    });

    describe('with a note and a controller press on the same content beat', () => {
        function pressRow(): { id: string; controller: number; value: number; beat: number; channel: number } {
            return { id: 'cc-64', controller: 64, value: 127, beat: 0, channel: 0 };
        }

        function seedAnchoredFourBeatLoop(): void {
            seed([
                {
                    ...clip('c-keys', 't-keys', 'midi'),
                    startBeat: 4,
                    endBeat: 16,
                    loopEnabled: true,
                    loopLength: 4,
                    loopOriginBeat: 4,
                },
            ]);
            midiStore.set({
                ...defaultMidiStoreState,
                notesByClipId: { 'c-keys': [{ id: 'n-head', pitch: 60, startBeat: 0, duration: 0.25, velocity: 100 }] },
                ccByClipId: { 'c-keys': [pressRow()] },
            });
        }

        function storedPressBeats(): number[] {
            return (midiStore.value?.ccByClipId['c-keys'] ?? []).map((row) => row.beat);
        }

        function projectedPresses(fromBeat: number, toBeat: number): number[] {
            const rows = midiStore.value?.ccByClipId['c-keys'] ?? [];
            return projectClipControllerEvents({
                controlChanges: rows,
                clip: readClip('c-keys'),
                fromBeat,
                toBeat,
            }).map((event) => event.beat);
        }

        it('a trim across one loop length fires the press at every pass the note sounds', () => {
            // Advance exactly one 4-beat loop (start 4 -> 8): the offset follows to 4
            // and both rows stay at beat 0, inside the region the projector reads
            // ([0, 4)).
            seedAnchoredFourBeatLoop();

            expect(trimClipStart('c-keys', 8)).toBe(true);

            expect(readClip('c-keys').midiOffsetBeats).toBe(4);
            expect(getNotesForClip('c-keys').map((note) => note.startBeat)).toEqual([0]);
            expect(storedPressBeats()).toEqual([0]);
            expect(projectedPresses(8, 16)).toEqual([8, 12]);
        });

        it('a sub-loop trim moves the press with the notes — which is not at all', () => {
            // Delta 2 is non-zero but below the loop, so the wrap never re-bases:
            // the shift is zero and both rows stay put. The press (content 0) now
            // sits at the region's wrapped head, so the projector replays it at
            // 8 and 12 — the passes the note sounds — and its value-in-force rule
            // carries the held pedal to the pass heads 6, 10, 14. The carries are
            // the projector's hold semantics, not relocations: the stored row
            // itself never left beat 0.
            seedAnchoredFourBeatLoop();

            expect(trimClipStart('c-keys', 6)).toBe(true);

            expect(readClip('c-keys').midiOffsetBeats).toBe(2);
            expect(getNotesForClip('c-keys').map((note) => note.startBeat)).toEqual([0]);
            expect(storedPressBeats()).toEqual([0]);
            expect(projectedPresses(6, 16)).toEqual([6, 8, 10, 12, 14]);
        });
    });
});
