import { afterEach, describe, expect, it } from 'vitest';

import { defaultMidiStoreState, midiStore } from '#/modules/MIDI/stores';
import { getNotesForClip, projectMidiClipPlayback } from '#/modules/MIDI/useCases';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { handleTrimClipStart } from '../../../handlers/clip/handleTrimClipStart';
import { type Clip, createTrack } from '../../../models/Track';
import { defaultTrackState, trackStore } from '../../../stores/trackStore';
import { clipHasNotesBeforeOffset } from '../clipHasNotesBeforeOffset';
import { planStartTrim } from '../planStartTrim';
import { trimClipStart } from '../trimClipStart';

function midiClip(overrides: Parameters<typeof ClipDummy.create>[0] = {}) {
    return ClipDummy.create({ type: 'midi', startBeat: 0, endBeat: 8, midiOffsetBeats: 0, ...overrides });
}

describe('planStartTrim', () => {
    afterEach(() => {
        trackStore.set(structuredClone(defaultTrackState));
        midiStore.set(structuredClone(defaultMidiStoreState));
    });

    it('plans nothing when the requested start does not precede the clip end', () => {
        expect(planStartTrim(midiClip(), 8)).toBeNull();
    });

    it('advances a MIDI clip head and the offset together and shifts no rows without a loop', () => {
        const plan = planStartTrim(midiClip(), 2);

        expect(plan).toMatchObject({ clip: { startBeat: 2, midiOffsetBeats: 2 }, rowShiftBeats: 0 });
    });

    it('refuses a MIDI trim whose own head is not finite', () => {
        expect(planStartTrim(midiClip({ startBeat: Number.NaN }), 2)).toBe('refused');
    });

    it('refuses a MIDI trim of a clip that carries a non-finite audio offset', () => {
        expect(planStartTrim(midiClip({ audioOffsetBeats: Number.POSITIVE_INFINITY }), 2)).toBe('refused');
    });

    it('refuses a MIDI trim when the stored offset leaves a non-finite figure', () => {
        expect(planStartTrim(midiClip({ midiOffsetBeats: Number.POSITIVE_INFINITY }), 2)).toBe('refused');
    });

    it('restores a recorded offset verbatim and shifts the rows by the exact reverse', () => {
        const plan = planStartTrim(midiClip({ startBeat: 2, midiOffsetBeats: 2 }), 0, { midiOffsetBeats: 7 });

        expect(plan).toMatchObject({ clip: { startBeat: 0, midiOffsetBeats: 7 }, rowShiftBeats: 7 });
    });

    it('restores explicit zero offsets as own keys', () => {
        const plan = planStartTrim(midiClip({ startBeat: 2, audioOffsetBeats: 2, midiOffsetBeats: 2 }), 0, {
            audioOffsetBeats: 0,
            midiOffsetBeats: 0,
        });

        expect(plan).toMatchObject({ clip: { startBeat: 0, audioOffsetBeats: 0, midiOffsetBeats: 0 } });
        expect(plan !== null && plan !== 'refused' && Object.hasOwn(plan.clip, 'audioOffsetBeats')).toBe(true);
        expect(plan !== null && plan !== 'refused' && Object.hasOwn(plan.clip, 'midiOffsetBeats')).toBe(true);
    });

    it('deletes both offset keys when the recorded clip carried neither', () => {
        const plan = planStartTrim(midiClip({ startBeat: 2, audioOffsetBeats: 2, midiOffsetBeats: 2 }), 0, {
            audioOffsetBeats: null,
            midiOffsetBeats: null,
        });

        expect(plan).toMatchObject({ clip: { startBeat: 0 }, rowShiftBeats: 0 });
        expect(plan !== null && plan !== 'refused' && Object.hasOwn(plan.clip, 'audioOffsetBeats')).toBe(false);
        expect(plan !== null && plan !== 'refused' && Object.hasOwn(plan.clip, 'midiOffsetBeats')).toBe(false);
    });

    it('mints loopOriginBeat shifted by phase only when hasNotesBeforeOffset is true', () => {
        const noLength = midiClip({
            startBeat: 8,
            endBeat: 12,
            midiOffsetBeats: 3,
            loopEnabled: true,
        });
        expect(planStartTrim(noLength, 9, { hasNotesBeforeOffset: true })).toMatchObject({
            clip: { startBeat: 9, midiOffsetBeats: 1, loopOriginBeat: 5 },
            rowShiftBeats: -3,
        });
        expect(planStartTrim(noLength, 9, { hasNotesBeforeOffset: false })).toMatchObject({
            clip: { startBeat: 9, midiOffsetBeats: 1, loopOriginBeat: 8 },
            rowShiftBeats: -3,
        });
        // Pure projectClipFields omits hasNotesBeforeOffset because it does not read midiStore.
        expect(planStartTrim(noLength, 9)).toMatchObject({
            clip: { startBeat: 9, midiOffsetBeats: 1, loopOriginBeat: 8 },
            rowShiftBeats: -3,
        });

        const withLength = midiClip({
            startBeat: 8,
            endBeat: 16,
            midiOffsetBeats: 3,
            loopEnabled: true,
            loopLength: 4,
        });
        expect(planStartTrim(withLength, 9, { hasNotesBeforeOffset: true })).toMatchObject({
            clip: { startBeat: 9, midiOffsetBeats: 0, loopOriginBeat: 5 },
            rowShiftBeats: -4,
        });
    });

    it('mints loopOriginBeat at startBeat when unanchored MIDI offset is zero, negative, or a whole loop multiple', () => {
        for (const midiOffsetBeats of [0, -1, 100]) {
            const clip = midiClip({
                startBeat: 8,
                endBeat: 16,
                midiOffsetBeats,
                loopEnabled: true,
                loopLength: 4,
            });
            const plan = planStartTrim(clip, 9, { hasNotesBeforeOffset: true });
            if (plan === null || plan === 'refused') {
                throw new Error(`Expected valid plan for offset ${midiOffsetBeats}`);
            }
            expect(plan.clip.loopOriginBeat).toBe(8);
        }
    });

    it.each([
        {
            label: 'notes [3,4,5,6] with loopLength 4 mints startBeat 8 and keeps n1..n3 audible',
            loopLength: 4,
            endBeat: 12,
            noteBeats: [3, 4, 5, 6],
            expectedOrigin: 8,
            expectedPlayed: [
                { id: 'n-1', startBeat: 9 },
                { id: 'n-2', startBeat: 10 },
                { id: 'n-3', startBeat: 11 },
            ],
        },
        {
            label: 'notes [0,1,2,3] with loopLength 4 mints 5 and keeps n0..n2 audible',
            loopLength: 4,
            endBeat: 12,
            noteBeats: [0, 1, 2, 3],
            expectedOrigin: 5,
            expectedPlayed: [
                { id: 'n-0', startBeat: 9 },
                { id: 'n-1', startBeat: 10 },
                { id: 'n-2', startBeat: 11 },
            ],
        },
        {
            label: 'notes [0,1,2,3] with duration-derived loop mints 5 (postTrimLoopLength=3 rotates phase)',
            loopLength: undefined,
            endBeat: 12,
            noteBeats: [0, 1, 2, 3],
            expectedOrigin: 5,
            expectedPlayed: [
                { id: 'n-1', startBeat: 9 },
                { id: 'n-2', startBeat: 10 },
                { id: 'n-0', startBeat: 11 },
            ],
        },
        {
            label: 'notes [3,4,5,6] with duration-derived loop mints 8 and keeps 3 notes audible',
            loopLength: undefined,
            endBeat: 12,
            noteBeats: [3, 4, 5, 6],
            expectedOrigin: 8,
            expectedPlayed: [
                { id: 'n-1', startBeat: 9 },
                { id: 'n-2', startBeat: 10 },
                { id: 'n-0', startBeat: 11 },
            ],
        },
        {
            label: 'offset 4 - 1e-13 with notes [0..3] mints 4 + 1e-13 and keeps all 4 notes',
            loopLength: 4,
            endBeat: 16,
            midiOffsetBeats: 4 - 1e-13,
            noteBeats: [0, 1, 2, 3],
            expectedOrigin: 4 + 1e-13,
            expectedPlayed: [
                { id: 'n-1', startBeat: 9 },
                { id: 'n-2', startBeat: 10 },
                { id: 'n-3', startBeat: 11 },
                { id: 'n-0', startBeat: 12 },
                { id: 'n-1', startBeat: 13 },
                { id: 'n-2', startBeat: 14 },
                { id: 'n-3', startBeat: 15 },
            ],
        },
        {
            label: 'offset 4 - 1e-13 with notes [4..7] mints 8 and keeps notes audible',
            loopLength: 4,
            endBeat: 16,
            midiOffsetBeats: 4 - 1e-13,
            noteBeats: [4, 5, 6, 7],
            expectedOrigin: 8,
            expectedPlayed: [
                { id: 'n-1', startBeat: 9 },
                { id: 'n-2', startBeat: 10 },
                { id: 'n-3', startBeat: 11 },
                { id: 'n-0', startBeat: 12 },
                { id: 'n-1', startBeat: 13 },
                { id: 'n-2', startBeat: 14 },
                { id: 'n-3', startBeat: 15 },
            ],
        },
    ])('trimClipStart and planStartTrim agree: $label', (testCase) => {
        const clip = midiClip({
            id: 'c-unanchored',
            trackId: 't-keys',
            startBeat: 8,
            endBeat: testCase.endBeat,
            midiOffsetBeats: testCase.midiOffsetBeats ?? 3,
            loopEnabled: true,
        });
        if (testCase.loopLength !== undefined) {
            clip.loopLength = testCase.loopLength;
        }
        delete clip.loopOriginBeat;
        const track = createTrack({ id: 't-keys', name: 'Keys', kind: 'midi', withoutDefaultDevice: true });
        trackStore.set({ ...defaultTrackState, tracks: [{ ...track, clips: [clip] }] });
        midiStore.set({
            ...defaultMidiStoreState,
            notesByClipId: {
                'c-unanchored': testCase.noteBeats.map((startBeat, index) => ({
                    id: `n-${index}`,
                    pitch: 60 + index,
                    startBeat,
                    duration: 0.25,
                    velocity: 100,
                })),
            },
        });

        const plan = planStartTrim(clip, 9, {
            hasNotesBeforeOffset: clipHasNotesBeforeOffset(clip, 9),
        });
        if (plan === null || plan === 'refused') {
            throw new Error('Expected a start trim plan');
        }
        expect(plan.clip.loopOriginBeat).toBeCloseTo(testCase.expectedOrigin, 11);
        expect(trimClipStart(clip.id, 9)).toBe(true);
        const trimmed = trackStore.value!.tracks[0]!.clips[0]!;
        expect(trimmed.loopOriginBeat).toBeCloseTo(testCase.expectedOrigin, 11);
        const played = projectMidiClipPlayback({
            notes: getNotesForClip(clip.id),
            controlChanges: [],
            clip: trimmed,
        })
            .notes.map((n) => ({ id: n.id, startBeat: Math.round(n.startBeat * 1e9) / 1e9 }))
            .sort((a, b) => a.startBeat - b.startBeat);
        expect(played).toEqual(testCase.expectedPlayed);
    });

    it('anchors a zero-offset looped MIDI clip at the old head when its start is revealed left', () => {
        const plan = planStartTrim(
            midiClip({ startBeat: 8, endBeat: 20, loopEnabled: true, loopLength: 4, midiOffsetBeats: 0 }),
            4
        );

        expect(plan).toMatchObject({
            clip: { startBeat: 4, midiOffsetBeats: 0, loopOriginBeat: 8 },
            rowShiftBeats: 4,
        });
    });

    it('anchors a negative-offset looped MIDI clip at the old head less its offset when its start is revealed left', () => {
        const plan = planStartTrim(
            midiClip({ startBeat: 8, endBeat: 20, loopEnabled: true, loopLength: 4, midiOffsetBeats: -1 }),
            4
        );

        expect(plan).toMatchObject({
            clip: { startBeat: 4, midiOffsetBeats: 3, loopOriginBeat: 9 },
            rowShiftBeats: 8,
        });
    });

    it.each([
        {
            label: 'rows the unanchored trim drops do not widen the retained span',
            startBeat: 8,
            endBeat: 20,
            loopLength: 4,
            midiOffsetBeats: 1,
            newStartBeat: 4,
            noteBeats: [-0.5, 0.5, 4.0],
            expectedOrigin: 6.5,
        },
        {
            label: 'a default anchor covers all retained rows',
            startBeat: 8,
            endBeat: 20,
            loopLength: 4,
            midiOffsetBeats: 1,
            newStartBeat: 6,
            noteBeats: [1, 2],
            expectedOrigin: 7,
        },
        {
            label: 'a positive offset lowers the floor to the earliest retained row',
            startBeat: 8,
            endBeat: 20,
            loopLength: 4,
            midiOffsetBeats: 2,
            newStartBeat: 4,
            noteBeats: [-1.5, 1.5, 3.0],
            expectedOrigin: 4.5,
        },
        {
            label: 'a negative offset prioritizes the earliest retained row',
            startBeat: 8,
            endBeat: 20,
            loopLength: 4,
            midiOffsetBeats: -1,
            newStartBeat: 4,
            noteBeats: [-4.5, -1.5, 0],
            expectedOrigin: 4.5,
        },
    ])('keeps every row the unanchored reveal retains audible: $label', (testCase) => {
        const clip = midiClip({
            id: 'c-reveal',
            trackId: 't-keys',
            startBeat: testCase.startBeat,
            endBeat: testCase.endBeat,
            midiOffsetBeats: testCase.midiOffsetBeats,
            loopEnabled: true,
            loopLength: testCase.loopLength,
        });
        const notes = testCase.noteBeats.map((startBeat, index) => ({
            id: `n-${index}`,
            pitch: 60 + index,
            startBeat,
            duration: 0.25,
            velocity: 100,
        }));
        midiStore.set({ ...defaultMidiStoreState, notesByClipId: { [clip.id]: notes } });

        const plan = planStartTrim(clip, testCase.newStartBeat);
        if (plan === null || plan === 'refused') {
            throw new Error(`Expected a valid reveal plan for ${testCase.label}`);
        }

        expect(plan.clip.loopOriginBeat).toBeCloseTo(testCase.expectedOrigin, 11);
        const shiftedNotes = notes.map((note) => ({
            ...note,
            startBeat: note.startBeat + (plan.rowShiftBeats ?? 0),
        }));
        const unanchoredClip: Clip = structuredClone(plan.clip);
        delete unanchoredClip.loopOriginBeat;
        const playedNoteIds = (playbackClip: Clip): Set<string> => {
            const projected = projectMidiClipPlayback({
                notes: shiftedNotes,
                controlChanges: [],
                clip: playbackClip,
            });
            return new Set(projected.notes.map((note) => note.id));
        };
        const unanchoredIds = playedNoteIds(unanchoredClip);
        const anchoredIds = playedNoteIds(plan.clip);

        expect(Array.from(unanchoredIds).filter((id) => !anchoredIds.has(id))).toEqual([]);
        expect(anchoredIds.size).toBeGreaterThan(0);
    });

    it('uses the effective loop length when the fresh reveal selects its anchor', () => {
        const clip = midiClip({
            id: 'c-clamped',
            trackId: 't-keys',
            startBeat: 8,
            endBeat: 4104,
            loopLength: 0.3,
            loopEnabled: true,
            midiOffsetBeats: 1.5,
        });
        midiStore.set({
            ...defaultMidiStoreState,
            notesByClipId: {
                'c-clamped': [{ id: 'n-0', pitch: 60, startBeat: -0.1, duration: 0.25, velocity: 100 }],
            },
        });

        const plan = planStartTrim(clip, 6);
        if (plan === null || plan === 'refused') {
            throw new Error('Expected a valid reveal plan for a clamped loop length');
        }

        expect(plan.clip.loopOriginBeat).toBeCloseTo(6.4, 11);
    });

    it('describes and executes the retained-row anchor of a fresh leftward reveal', () => {
        const clip = midiClip({
            id: 'c-reveal',
            trackId: 't-keys',
            startBeat: 8,
            endBeat: 20,
            loopLength: 4,
            loopEnabled: true,
            midiOffsetBeats: 1,
        });
        const notes = [-0.5, 0.5, 4.0].map((startBeat, index) => ({
            id: `n-${index}`,
            pitch: 60 + index,
            startBeat,
            duration: 0.25,
            velocity: 100,
        }));
        midiStore.set({ ...defaultMidiStoreState, notesByClipId: { 'c-reveal': notes } });
        const track = createTrack({ id: 't-keys', name: 'Keys', kind: 'midi', withoutDefaultDevice: true });
        trackStore.set({ ...defaultTrackState, tracks: [{ ...track, clips: [clip] }] });
        const action = { type: 'trimClipStart', payload: { clipId: 'c-reveal', newStartBeat: 4 } } as const;
        const description = handleTrimClipStart.describe(action);
        if (description.inverseAction?.type !== 'trimClipStart' || description.redoAction?.type !== 'trimClipStart') {
            throw new Error('Expected trim inverse and redo actions');
        }

        expect(description.inverseAction.payload.expectedLoopOriginBeat).toBe(6.5);
        expect(description.redoAction.payload.appliedLoopOriginBeat).toBe(6.5);
        expect(handleTrimClipStart.execute(action)).toEqual({ status: 'written' });
        expect(trackStore.value?.tracks[0]?.clips[0]?.loopOriginBeat).toBe(6.5);
    });
});
