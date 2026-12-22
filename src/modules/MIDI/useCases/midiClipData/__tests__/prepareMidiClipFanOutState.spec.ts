import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { valuesEqual } from '#/utils/structuralEquality';

import { midiStore } from '../../../stores/midiStore';
import { projectFrozenMidiTakeWindow } from '../../../stores/projectFrozenMidiTakeWindow';
import { hasFrozenMidiBendOwnerInversion } from '../hasFrozenMidiBendOwnerInversion';
import { materializeFrozenMidiTakeRows } from '../materializeFrozenMidiTakeRows';
import { prepareMidiClipFanOutState } from '../prepareMidiClipFanOutState';
import { projectChannelBend } from '../projectChannelBend';
import { projectClipControllerEvents } from '../projectClipControllerEvents';
import { projectMidiClipPlayback } from '../projectMidiClipPlayback';
import { restoreMidiClipGlueState } from '../restoreMidiClipGlueState';
import { verifyFrozenControllerAndBendParity } from '../verifyFrozenControllerAndBendParity';

const EMPTY_STATE = { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} };

function note(id: string, startBeat: number, pitch: number, probability?: number) {
    const row = { id, pitch, startBeat, duration: 1, velocity: 100 };
    if (probability === undefined) {
        return row;
    }
    return { ...row, probability };
}

describe('prepareMidiClipFanOutState', () => {
    beforeEach(() => {
        midiStore.set(EMPTY_STATE);
    });

    afterEach(() => {
        midiStore.set(EMPTY_STATE);
    });

    it('copies one source onto two targets with fresh row ids and the source’s own presence', () => {
        midiStore.set({
            notesByClipId: { 'source-a': [note('note-1', 1, 60), note('note-2', 2, 64)] },
            ccByClipId: { 'source-a': [{ id: 'cc-1', controller: 1, value: 0.25, beat: 1, channel: 0 }] },
            // No pitch-bend slot at all: a target must come back absent rather
            // than holding an empty array, or the store shape drifts.
            pitchBendByClipId: {},
        });

        const plan = prepareMidiClipFanOutState({
            sourceClipIds: ['source-a'],
            copies: [
                { sourceClipId: 'source-a', targetClipId: 'fragment-1' },
                { sourceClipId: 'source-a', targetClipId: 'fragment-2' },
            ],
        });

        expect(plan).not.toBeNull();
        // Both snapshots name the same ids in the same order — the precondition
        // `midiClipGlueStateMatches` enforces on the transition it guards.
        expect(plan!.previous.clips.map((clip) => clip.clipId)).toEqual(['source-a', 'fragment-1', 'fragment-2']);
        expect(plan!.next.clips.map((clip) => clip.clipId)).toEqual(['source-a', 'fragment-1', 'fragment-2']);

        expect(plan!.next.clips[0]!.data).toEqual({
            notes: { present: false, value: [] },
            controlChanges: { present: false, value: [] },
            pitchBends: { present: false, value: [] },
        });
        for (const fragment of plan!.next.clips.slice(1)) {
            expect(fragment.data.notes.present).toBe(true);
            expect(fragment.data.notes.value).toMatchObject([
                { pitch: 60, startBeat: 1, duration: 1, velocity: 100 },
                { pitch: 64, startBeat: 2, duration: 1, velocity: 100 },
            ]);
            expect(fragment.data.controlChanges.value).toMatchObject([{ controller: 1, beat: 1 }]);
            expect(fragment.data.pitchBends.present).toBe(false);
        }

        const copiedIds = plan!.next.clips
            .slice(1)
            .flatMap((fragment) => [
                ...fragment.data.notes.value.map((row) => row.id),
                ...fragment.data.controlChanges.value.map((row) => row.id),
            ]);
        // Every copied row is a new identity: two fragments carrying the same
        // note id would make one row's edits reach both.
        expect(new Set(copiedIds).size).toBe(copiedIds.length);
        expect(copiedIds.every((id) => id.startsWith('note-dup-') || id.startsWith('cc-dup-'))).toBe(true);
    });

    it('retires a source no fragment copies from', () => {
        // A clip the comp fully covers produces no fragment, and the clip
        // itself stops existing — so its rows must go with it.
        midiStore.set({
            notesByClipId: { covered: [note('note-1', 1, 60)], kept: [note('note-2', 1, 62)] },
            ccByClipId: {},
            pitchBendByClipId: {},
            migratedAbsoluteNoteClipIds: ['covered', 'kept'],
        });

        const plan = prepareMidiClipFanOutState({
            sourceClipIds: ['covered', 'kept'],
            copies: [{ sourceClipId: 'kept', targetClipId: 'fragment-1' }],
        });

        expect(plan!.next.clips.map((clip) => [clip.clipId, clip.data.notes.present])).toEqual([
            ['covered', false],
            ['kept', false],
            ['fragment-1', true],
        ]);
        expect(plan!.next.migratedAbsoluteNoteClipIds.value).toEqual(['fragment-1']);
    });

    it('moves each migration marker onto the fragments cut from that source', () => {
        midiStore.set({
            notesByClipId: { 'source-a': [note('note-1', 1, 60)], 'source-b': [note('note-2', 1, 62)] },
            ccByClipId: {},
            pitchBendByClipId: {},
            // 'untouched' belongs to another track's clip and must stay put.
            migratedAbsoluteNoteClipIds: ['untouched', 'source-a'],
        });

        const plan = prepareMidiClipFanOutState({
            sourceClipIds: ['source-a', 'source-b'],
            copies: [
                { sourceClipId: 'source-a', targetClipId: 'fragment-1' },
                { sourceClipId: 'source-a', targetClipId: 'fragment-2' },
                { sourceClipId: 'source-b', targetClipId: 'fragment-3' },
            ],
        });

        // A marker means "this data is already converted", and each fragment
        // carries that same converted data; 'source-b' was never converted, so
        // the fragment cut from it stays unmarked.
        expect(plan!.next.migratedAbsoluteNoteClipIds.value).toEqual(['untouched', 'fragment-1', 'fragment-2']);
        expect(plan!.previous.migratedAbsoluteNoteClipIds).toEqual({
            present: true,
            value: ['untouched', 'source-a'],
        });
    });

    it('refuses a target that already holds MIDI data', () => {
        midiStore.set({
            notesByClipId: { 'source-a': [note('note-1', 1, 60)], occupied: [note('note-2', 1, 62)] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });

        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['source-a'],
                copies: [{ sourceClipId: 'source-a', targetClipId: 'occupied' }],
            })
        ).toBeNull();
    });

    it('refuses a source note whose probability roll depends on its clip id', () => {
        // The roll is seeded by clip id, so a copy under a new id keeps or
        // drops different notes than the original — the copy would not sound
        // like what it replaces.
        midiStore.set({
            notesByClipId: { 'source-a': [note('note-1', 1, 60, 50)] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });

        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['source-a'],
                copies: [{ sourceClipId: 'source-a', targetClipId: 'fragment-1' }],
            })
        ).toBeNull();
    });

    it.each([0, 100])('allows probability %i, which every clip id rolls the same way', (probability) => {
        midiStore.set({
            notesByClipId: { 'source-a': [note('note-1', 1, 60, probability)] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });

        const plan = prepareMidiClipFanOutState({
            sourceClipIds: ['source-a'],
            copies: [{ sourceClipId: 'source-a', targetClipId: 'fragment-1' }],
        });

        expect(plan!.next.clips[1]!.data.notes.value).toMatchObject([{ probability }]);
    });

    it('refuses a copy whose source is not one of the retired clips', () => {
        midiStore.set({
            notesByClipId: { 'source-a': [note('note-1', 1, 60)] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });

        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['source-a'],
                copies: [{ sourceClipId: 'stranger', targetClipId: 'fragment-1' }],
            })
        ).toBeNull();
    });

    it('round-trips the whole store through the transition and back', () => {
        midiStore.set({
            notesByClipId: { 'source-a': [note('note-1', 1, 60)], 'source-b': [] },
            ccByClipId: { 'source-a': [{ id: 'cc-1', controller: 7, value: 0.5, beat: 0, channel: 0 }] },
            pitchBendByClipId: { 'source-b': [{ id: 'pb-1', value: 2048, beat: 2, channel: 0 }] },
            migratedAbsoluteNoteClipIds: ['source-a'],
        });
        const start = structuredClone(midiStore.value!);

        const plan = prepareMidiClipFanOutState({
            sourceClipIds: ['source-a', 'source-b'],
            copies: [
                { sourceClipId: 'source-a', targetClipId: 'fragment-1' },
                { sourceClipId: 'source-a', targetClipId: 'fragment-2' },
                { sourceClipId: 'source-b', targetClipId: 'fragment-3' },
            ],
        })!;

        expect(restoreMidiClipGlueState({ expected: plan.previous, replacement: plan.next })).toBe(true);
        expect(Object.hasOwn(midiStore.value!.notesByClipId, 'source-a')).toBe(false);
        expect(midiStore.value!.notesByClipId['fragment-1']).toMatchObject([{ pitch: 60, startBeat: 1 }]);
        expect(midiStore.value!.migratedAbsoluteNoteClipIds).toEqual(['fragment-1', 'fragment-2']);

        expect(restoreMidiClipGlueState({ expected: plan.next, replacement: plan.previous })).toBe(true);
        // Undo must land on the exact starting shape, including the empty
        // array that 'source-b' held and the absent slots it did not.
        expect(valuesEqual(midiStore.value!, start)).toBe(true);
    });

    it('filters notes by recordingPassIndex, keeps untagged manual notes, and strips recordingPassIndex on copies', () => {
        midiStore.set({
            notesByClipId: {
                'source-loop': [
                    { ...note('n-p0', 0.5, 60), recordingPassIndex: 0 },
                    { ...note('n-p1', 0.5, 64), recordingPassIndex: 1 },
                    note('n-manual', 1.5, 72),
                ],
            },
            ccByClipId: { 'source-loop': [{ id: 'cc-1', controller: 64, value: 127, beat: 0.5, channel: 0 }] },
            pitchBendByClipId: { 'source-loop': [{ id: 'pb-1', value: 1024, beat: 1, channel: 0 }] },
        });
        const start = structuredClone(midiStore.value!);

        const plan = prepareMidiClipFanOutState({
            sourceClipIds: ['source-loop'],
            copies: [
                { sourceClipId: 'source-loop', targetClipId: 'frag-p0', recordingPassIndex: 0 },
                { sourceClipId: 'source-loop', targetClipId: 'frag-p1', recordingPassIndex: 1 },
                { sourceClipId: 'source-loop', targetClipId: 'frag-p2', recordingPassIndex: 2 },
            ],
        });

        expect(plan).not.toBeNull();
        const frag0 = plan!.next.clips.find((clip) => clip.clipId === 'frag-p0')!;
        const frag1 = plan!.next.clips.find((clip) => clip.clipId === 'frag-p1')!;
        const frag2 = plan!.next.clips.find((clip) => clip.clipId === 'frag-p2')!;
        expect(frag0.data.notes.value.map((row) => row.pitch)).toEqual([60, 72]);
        expect(frag1.data.notes.value.map((row) => row.pitch)).toEqual([64, 72]);
        expect(frag2.data.notes).toEqual({
            present: true,
            value: [expect.objectContaining({ pitch: 72, startBeat: 1.5 })],
        });
        expect(
            [...frag0.data.notes.value, ...frag1.data.notes.value].some((row) =>
                Object.hasOwn(row, 'recordingPassIndex')
            )
        ).toBe(false);

        expect(restoreMidiClipGlueState({ expected: plan!.previous, replacement: plan!.next })).toBe(true);
        expect(restoreMidiClipGlueState({ expected: plan!.next, replacement: plan!.previous })).toBe(true);
        expect(valuesEqual(midiStore.value!, start)).toBe(true);
    });

    it('allows identity-dependent probability on an unselected recording pass while refusing it on the selected pass', () => {
        midiStore.set({
            notesByClipId: {
                'source-loop': [
                    { ...note('n-p0-prob', 0.5, 60, 50), recordingPassIndex: 0 },
                    { ...note('n-p1-sure', 0.5, 64, 100), recordingPassIndex: 1 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });

        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['source-loop'],
                copies: [{ sourceClipId: 'source-loop', targetClipId: 'frag-p0', recordingPassIndex: 0 }],
            })
        ).toBeNull();

        const plan = prepareMidiClipFanOutState({
            sourceClipIds: ['source-loop'],
            copies: [{ sourceClipId: 'source-loop', targetClipId: 'frag-p1', recordingPassIndex: 1 }],
        });
        expect(plan).not.toBeNull();
        expect(plan!.next.clips[1]!.data.notes.value.map((row) => row.pitch)).toEqual([64]);
    });

    it('refuses invalid recordingPassIndex values on a copy descriptor or frozenSource note', () => {
        midiStore.set({
            notesByClipId: { 'source-a': [note('n-1', 1, 60)] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['source-a'],
                copies: [{ sourceClipId: 'source-a', targetClipId: 'frag-1', recordingPassIndex: -1 }],
            })
        ).toBeNull();
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['source-a'],
                copies: [{ sourceClipId: 'source-a', targetClipId: 'frag-1', recordingPassIndex: 1.5 }],
            })
        ).toBeNull();

        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['source-a'],
                copies: [
                    {
                        sourceClipId: 'source-a',
                        targetClipId: 'frag-1',
                        recordingPassIndex: 0,
                        frozenSource: {
                            sourceClipId: 'orig-clip',
                            rows: {
                                notes: { present: true, value: [{ ...note('n-bad', 1, 60), recordingPassIndex: 1.5 }] },
                                controlChanges: { present: false, value: [] },
                                pitchBends: { present: false, value: [] },
                            },
                            sourceEntryBeat: 0,
                            sourceEndBeat: 4,
                            phaseHeadBeat: 0,
                            passLengthBeats: 4,
                        },
                    },
                ],
            })
        ).toBeNull();
    });

    it('materializes frozenSource rows instead of live store rows and respects read bounds and closing pedal lifts', () => {
        midiStore.set({
            notesByClipId: { 'host-clip': [note('live-note', 0, 48)] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const start = structuredClone(midiStore.value!);

        const frozenSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [
                        { ...note('f-p0', 4.5, 60), recordingPassIndex: 0 },
                        {
                            ...note('f-p1-cross', 3, 67),
                            duration: 3,
                            recordingPassIndex: 1,
                            expression: {
                                pressure: [
                                    { offsetBeats: 0.5, value: 40 },
                                    { offsetBeats: 1.5, value: 90 },
                                ],
                            },
                        },
                        // Zero-duration notes: before readStart (dropped), inside [4, 7) (kept), at readEnd (dropped).
                        { ...note('f-p1-zero-before', 3.5, 62), duration: 0, recordingPassIndex: 1 },
                        { ...note('f-p1-zero-in', 5.5, 65), duration: 0, recordingPassIndex: 1 },
                        { ...note('f-p1-zero-end', 7, 69), duration: 0, recordingPassIndex: 1 },
                        { ...note('f-p1-after', 7.5, 72), recordingPassIndex: 1 },
                    ],
                },
                controlChanges: {
                    present: true,
                    value: [
                        // Two distinct RPN writes before readStartBeat (4): RPN 0:0 = ±12 at beat 1,
                        // followed by Null RPN (101=127, 100=127) at beat 2. Naive last-value CC
                        // carry would collapse to 101=127, 100=127, 6=12 and lose the RPN 0:0 range.
                        { id: 'cc-rpn-msb', controller: 101, value: 0, beat: 1, channel: 0 },
                        { id: 'cc-rpn-lsb', controller: 100, value: 0, beat: 1, channel: 0 },
                        { id: 'cc-data-msb', controller: 6, value: 12, beat: 1, channel: 0 },
                        { id: 'cc-null-msb', controller: 101, value: 127, beat: 2, channel: 0 },
                        { id: 'cc-null-lsb', controller: 100, value: 127, beat: 2, channel: 0 },
                        { id: 'cc-mod-carry', controller: 1, value: 64, beat: 2, channel: 0 },
                        { id: 'cc-closing-lift', controller: 64, value: 0, beat: 7, channel: 0 },
                        { id: 'cc-after', controller: 1, value: 127, beat: 7.5, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [
                        { id: 'pb-carry', value: 2048, beat: 2, channel: 0 },
                        { id: 'pb-inside', value: 4096, beat: 5, channel: 0 },
                        { id: 'pb-at-end', value: 1024, beat: 7, channel: 0 },
                    ],
                },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 4,
            passLengthBeats: 4,
            readStartBeat: 4,
            readEndBeat: 7,
        };

        // Fragment [3, 7) starts before readStartBeat (4) and ends right at readEndBeat (7):
        // carries before 4 are projected onto beat 4, crossing note is trimmed with expression sliced,
        // and the pedal lift on 7 survives as the closing line.
        const plan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-frozen',
                    recordingPassIndex: 1,
                    frozenSource,
                    fragmentStartBeat: 3,
                    fragmentEndBeat: 7,
                },
            ],
        });

        expect(plan).not.toBeNull();
        const frozenData = plan!.next.clips[1]!.data;
        expect(frozenData.notes.value).toMatchObject([
            {
                pitch: 67,
                startBeat: 4,
                duration: 2,
                pressure: 40,
                expression: { pressure: [{ offsetBeats: 0.5, value: 90 }] },
            },
            {
                pitch: 65,
                startBeat: 5.5,
                duration: 0,
            },
        ]);
        expect(frozenData.notes.value[0]!.id).not.toBe('f-p1-cross');
        // No raw CC before readStartBeat (4) leaks; reconciled RPN sequence declares RPN 0:0 = ±12
        // THEN selects Null RPN at beat 4, ahead of carried mod wheel and closing pedal lift at 7.
        expect(
            frozenData.controlChanges.value.map(({ controller, value, beat }) => ({ controller, value, beat }))
        ).toEqual([
            { controller: 101, value: 0, beat: 4 },
            { controller: 100, value: 0, beat: 4 },
            { controller: 6, value: 12, beat: 4 },
            { controller: 38, value: 0, beat: 4 },
            { controller: 101, value: 127, beat: 4 },
            { controller: 100, value: 127, beat: 4 },
            { controller: 1, value: 64, beat: 4 },
            { controller: 64, value: 0, beat: 7 },
        ]);
        expect(frozenData.pitchBends.value).toMatchObject([
            { value: 2048, beat: 4 },
            { value: 4096, beat: 5 },
        ]);
        // Carried bend still evaluates at ±12 semitones through projectChannelBend.
        const bends = projectChannelBend({
            clips: [
                {
                    clip: { startBeat: 3, endBeat: 7, midiOffsetBeats: 3 },
                    controlChanges: frozenData.controlChanges.value,
                    pitchBends: frozenData.pitchBends.value,
                },
            ],
            frameAtBeat: (beat) => Math.round(beat * 48_000),
        });
        expect(bends.map(({ beat, value, rangeSemitones }) => ({ beat, value, rangeSemitones }))).toEqual([
            { beat: 4, value: 2048, rangeSemitones: 12 },
            { beat: 5, value: 4096, rangeSemitones: 12 },
        ]);

        expect(restoreMidiClipGlueState({ expected: plan!.previous, replacement: plan!.next })).toBe(true);
        expect(restoreMidiClipGlueState({ expected: plan!.next, replacement: plan!.previous })).toBe(true);
        expect(valuesEqual(midiStore.value!, start)).toBe(true);
    });

    it('reconciles multi-message pre-head RPN/NRPN state on ordinary unbounded frozen takes', () => {
        midiStore.set(EMPTY_STATE);
        const unboundedSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: { present: true, value: [note('n-in', 5, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        // Beat 1 sets RPN 0:0 = ±12; Beat 2 sets RPN 0:1 = 64 (fine tuning).
                        // Naive lane carry on an ordinary flattened clip would drop RPN 0:0 entirely.
                        { id: 'rpn0-msb', controller: 101, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn0-lsb', controller: 100, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn0-data', controller: 6, value: 12, beat: 1, channel: 0 },
                        { id: 'rpn1-msb', controller: 101, value: 0, beat: 2, channel: 0 },
                        { id: 'rpn1-lsb', controller: 100, value: 1, beat: 2, channel: 0 },
                        { id: 'rpn1-data', controller: 6, value: 64, beat: 2, channel: 0 },
                        { id: 'cc-closing', controller: 64, value: 0, beat: 8, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-in', value: 4096, beat: 5, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
        };

        const plan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-unbounded',
                    frozenSource: unboundedSource,
                    fragmentStartBeat: 4,
                    fragmentEndBeat: 8,
                },
            ],
        });

        expect(plan).not.toBeNull();
        const data = plan!.next.clips[1]!.data;
        expect(data.controlChanges.value.map(({ controller, value, beat }) => ({ controller, value, beat }))).toEqual([
            { controller: 101, value: 0, beat: 4 },
            { controller: 100, value: 0, beat: 4 },
            { controller: 6, value: 12, beat: 4 },
            { controller: 38, value: 0, beat: 4 },
            { controller: 101, value: 0, beat: 4 },
            { controller: 100, value: 1, beat: 4 },
            { controller: 6, value: 64, beat: 4 },
            { controller: 38, value: 0, beat: 4 },
            { controller: 64, value: 0, beat: 8 },
        ]);

        // Playback of the flattened ordinary clip replays the full RPN sequence + closing lift + ±12 bend range.
        const playedCcs = projectClipControllerEvents({
            controlChanges: data.controlChanges.value,
            clip: { startBeat: 4, endBeat: 8, midiOffsetBeats: 4 },
            fromBeat: 0,
            toBeat: 10,
        });
        expect(
            playedCcs.map(({ controller, value, beat, closesClip }) => ({ controller, value, beat, closesClip }))
        ).toEqual([
            { controller: 101, value: 0, beat: 4, closesClip: false },
            { controller: 100, value: 0, beat: 4, closesClip: false },
            { controller: 6, value: 12, beat: 4, closesClip: false },
            { controller: 38, value: 0, beat: 4, closesClip: false },
            { controller: 101, value: 0, beat: 4, closesClip: false },
            { controller: 100, value: 1, beat: 4, closesClip: false },
            { controller: 6, value: 64, beat: 4, closesClip: false },
            { controller: 38, value: 0, beat: 4, closesClip: false },
            { controller: 64, value: 0, beat: 8, closesClip: true },
        ]);
        const playedBends = projectChannelBend({
            clips: [
                {
                    clip: { startBeat: 4, endBeat: 8, midiOffsetBeats: 4 },
                    controlChanges: data.controlChanges.value,
                    pitchBends: data.pitchBends.value,
                },
            ],
            frameAtBeat: (beat) => Math.round(beat * 48_000),
        });
        expect(playedBends).toMatchObject([{ beat: 5, value: 4096, rangeSemitones: 12 }]);
    });

    it('returns empty controllers and pitch bends without fabricating a closing lift when the read window is empty', () => {
        midiStore.set(EMPTY_STATE);
        const source = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: { present: true, value: [note('n-1', 5, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-before', controller: 1, value: 90, beat: 1, channel: 0 },
                        { id: 'cc-lift-before', controller: 64, value: 0, beat: 2, channel: 0 },
                        { id: 'cc-at-readstart', controller: 64, value: 0, beat: 4, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-before', value: 2048, beat: 1.5, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readStartBeat: 4,
            readEndBeat: 7,
        };

        // Fragment [0, 3) lies wholly before readStartBeat (4) -> empty source window.
        const beforePlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-empty-before',
                    frozenSource: source,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 3,
                },
            ],
        });
        expect(beforePlan).not.toBeNull();
        expect(beforePlan!.next.clips[1]!.data.controlChanges.value).toEqual([]);
        expect(beforePlan!.next.clips[1]!.data.pitchBends.value).toEqual([]);

        // Fragment [7, 10) starts at readEndBeat (7) -> empty source window.
        const afterPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-empty-after',
                    frozenSource: source,
                    fragmentStartBeat: 7,
                    fragmentEndBeat: 10,
                },
            ],
        });
        expect(afterPlan).not.toBeNull();
        expect(afterPlan!.next.clips[1]!.data.controlChanges.value).toEqual([]);
        expect(afterPlan!.next.clips[1]!.data.pitchBends.value).toEqual([]);

        // Looped fragment [0, 8) with loopLength 4 only reads [0, 4) per repeat, so readStartBeat: 5..7
        // never intersects any repeat window (must use strideBeats 4, not total fragment span 8).
        const loopedEmptySource = {
            ...source,
            readStartBeat: 5,
            readEndBeat: 7,
        };
        const loopedEmptyPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-empty-looped',
                    frozenSource: loopedEmptySource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 8,
                    loopEnabled: true,
                    loopLength: 4,
                },
            ],
        });
        expect(loopedEmptyPlan).not.toBeNull();
        expect(loopedEmptyPlan!.next.clips[1]!.data.controlChanges.value).toEqual([]);
        expect(loopedEmptyPlan!.next.clips[1]!.data.pitchBends.value).toEqual([]);
    });

    it('projects pre-readStartBeat carries onto readStartBeat even when no pre-head RPNs exist', () => {
        midiStore.set(EMPTY_STATE);
        const noRpnOverhangSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: { present: true, value: [note('n-in', 5, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-mod-before', controller: 1, value: 64, beat: 2, channel: 0 },
                        { id: 'cc-ped-before', controller: 64, value: 127, beat: 2.5, channel: 0 },
                        { id: 'cc-in', controller: 1, value: 96, beat: 5, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-before', value: 2048, beat: 2, channel: 0 }],
                },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 4,
            passLengthBeats: 4,
            readStartBeat: 4,
            readEndBeat: 7,
        };

        // Fragment [3, 7) starts before readStartBeat (4) with ZERO RPN rows:
        // raw rows at beat 2 / 2.5 must not leak before beat 4; carries project onto beat 4.
        const plan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-overhang-no-rpn',
                    frozenSource: noRpnOverhangSource,
                    fragmentStartBeat: 3,
                    fragmentEndBeat: 7,
                },
            ],
        });
        expect(plan).not.toBeNull();
        const data = plan!.next.clips[1]!.data;
        expect(data.controlChanges.value.map(({ controller, value, beat }) => ({ controller, value, beat }))).toEqual([
            { controller: 1, value: 64, beat: 4 },
            { controller: 64, value: 127, beat: 4 },
            { controller: 1, value: 96, beat: 5 },
        ]);
        expect(data.pitchBends.value.map(({ value, beat }) => ({ value, beat }))).toEqual([{ value: 2048, beat: 4 }]);
    });

    it('preserves loop-end-aligned readEndBeat closing pedal lifts and refuses mid-loop readEndBeat closing lifts', () => {
        midiStore.set(EMPTY_STATE);
        const loopEndAlignedSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: { present: true, value: [note('n-1', 1, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 0.5, channel: 0 },
                        // Non-lift CCs right on readEndBeat (4) must be dropped; only the pedal lift survives.
                        { id: 'cc-mod-end', controller: 1, value: 100, beat: 4, channel: 0 },
                        { id: 'cc-press-end', controller: 64, value: 127, beat: 4, channel: 0 },
                        { id: 'cc-lift-end', controller: 64, value: 0, beat: 4, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readEndBeat: 4,
        };

        // Loop [0, 8) with loopLength 4: Repeat 0 [0, 4) suppresses beat-4 lift on inner seam,
        // Repeat 1 [4, 8) emits it on closing line beat 8.
        const alignedPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-loop-aligned',
                    frozenSource: loopEndAlignedSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 8,
                    loopEnabled: true,
                    loopLength: 4,
                },
            ],
        });
        expect(alignedPlan).not.toBeNull();
        const alignedCcs = alignedPlan!.next.clips[1]!.data.controlChanges.value;
        expect(alignedCcs).toMatchObject([
            { controller: 64, value: 127, beat: 0.5 },
            { controller: 64, value: 0, beat: 4 },
        ]);
        const playedAlignedCcs = projectClipControllerEvents({
            controlChanges: alignedCcs,
            clip: { startBeat: 0, endBeat: 8, loopEnabled: true, loopLength: 4 },
            fromBeat: 0,
            toBeat: 10,
        });
        expect(playedAlignedCcs.map(({ value, beat, closesClip }) => ({ value, beat, closesClip }))).toEqual([
            { value: 127, beat: 0.5, closesClip: false },
            { value: 127, beat: 4.5, closesClip: false },
            { value: 0, beat: 8, closesClip: true },
        ]);

        // Mid-loop readEndBeat (3 < loopLength 4) closing Repeat 1 of [0, 7): Repeat 0 suppresses
        // beat-3 lift while Repeat 1 emits it at beat 7 — unrepresentable on one looped clip.
        const midLoopLiftSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: { present: true, value: [note('n-1', 1, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 0.5, channel: 0 },
                        { id: 'cc-lift-mid', controller: 64, value: 0, beat: 3, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readEndBeat: 3,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-loop-mid',
                        frozenSource: midLoopLiftSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 7,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();
    });

    it('refuses when collapsing a carried pitch bend onto headBeat would change its RPN 0 bend range', () => {
        midiStore.set(EMPTY_STATE);

        // Case 1: bend recorded under ±12 at beat 2, then RPN 0 changed to ±2 at beat 3 before headBeat 4.
        const twelveToTwoSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: { present: true, value: [note('n-1', 5, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'rpn-12-msb', controller: 101, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn-12-lsb', controller: 100, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn-12-data', controller: 6, value: 12, beat: 1, channel: 0 },
                        { id: 'rpn-2-msb', controller: 101, value: 0, beat: 3, channel: 0 },
                        { id: 'rpn-2-lsb', controller: 100, value: 0, beat: 3, channel: 0 },
                        { id: 'rpn-2-data', controller: 6, value: 2, beat: 3, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-12', value: 4096, beat: 2, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-12-to-2',
                        frozenSource: twelveToTwoSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).toBeNull();

        // Case 2: bend recorded under default ±2 at beat 1, then RPN 0 changed to ±12 at beat 2 before readStartBeat 4.
        const defaultToTwelveSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: { present: true, value: [note('n-1', 5, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'rpn-12-msb', controller: 101, value: 0, beat: 2, channel: 0 },
                        { id: 'rpn-12-lsb', controller: 100, value: 0, beat: 2, channel: 0 },
                        { id: 'rpn-12-data', controller: 6, value: 12, beat: 2, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-default', value: 4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 4,
            passLengthBeats: 4,
            readStartBeat: 4,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-2-to-12',
                        frozenSource: defaultToTwelveSource,
                        fragmentStartBeat: 3,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).toBeNull();
    });

    it('refuses malformed recordingPassIndex and non-finite or negative live midiStore rows without throwing', () => {
        const corruptedStates: NonNullable<typeof midiStore.value>[] = [
            {
                probabilitySeed: 1,
                notesByClipId: {
                    'source-live': [{ ...note('n-bad-dec', 1, 60), recordingPassIndex: 1.5 }],
                },
                ccByClipId: {},
                pitchBendByClipId: {},
            },
            {
                probabilitySeed: 1,
                notesByClipId: {
                    'source-live': [{ ...note('n-bad-undef', 1, 60), recordingPassIndex: undefined }],
                },
                ccByClipId: {},
                pitchBendByClipId: {},
            },
            {
                probabilitySeed: 1,
                notesByClipId: {
                    'source-live': [note('n-bad-start', Number.NaN, 60)],
                },
                ccByClipId: {},
                pitchBendByClipId: {},
            },
            {
                probabilitySeed: 1,
                notesByClipId: {
                    'source-live': [{ ...note('n-bad-dur-inf', 1, 60), duration: Number.POSITIVE_INFINITY }],
                },
                ccByClipId: {},
                pitchBendByClipId: {},
            },
            {
                probabilitySeed: 1,
                notesByClipId: {
                    'source-live': [{ ...note('n-bad-dur-neg', 1, 60), duration: -0.5 }],
                },
                ccByClipId: {},
                pitchBendByClipId: {},
            },
            {
                probabilitySeed: 1,
                notesByClipId: { 'source-live': [note('n-ok', 1, 60)] },
                ccByClipId: {
                    'source-live': [{ id: 'cc-bad-beat', controller: 64, value: 127, beat: Number.NaN, channel: 0 }],
                },
                pitchBendByClipId: {},
            },
            {
                probabilitySeed: 1,
                notesByClipId: { 'source-live': [note('n-ok', 1, 60)] },
                ccByClipId: {},
                pitchBendByClipId: {
                    'source-live': [{ id: 'pb-bad-beat', value: 1024, beat: Number.NEGATIVE_INFINITY, channel: 0 }],
                },
            },
        ];
        const valueSpy = vi.spyOn(midiStore, 'value', 'get');
        try {
            for (const corruptedState of corruptedStates) {
                valueSpy.mockReturnValue(corruptedState);
                expect(
                    prepareMidiClipFanOutState({
                        sourceClipIds: ['source-live'],
                        copies: [{ sourceClipId: 'source-live', targetClipId: 'frag-1', recordingPassIndex: 0 }],
                    })
                ).toBeNull();
            }

            valueSpy.mockReturnValue({
                probabilitySeed: 1,
                notesByClipId: {
                    'source-live': [{ ...note('n-zero-dur', 1, 60), duration: 0, recordingPassIndex: 0 }],
                },
                ccByClipId: {
                    'source-live': [{ id: 'cc-ok', controller: 64, value: 127, beat: 1, channel: 0 }],
                },
                pitchBendByClipId: {
                    'source-live': [{ id: 'pb-ok', value: 1024, beat: 1, channel: 0 }],
                },
            });
            expect(
                prepareMidiClipFanOutState({
                    sourceClipIds: ['source-live'],
                    copies: [{ sourceClipId: 'source-live', targetClipId: 'frag-1', recordingPassIndex: 0 }],
                })
            ).not.toBeNull();
        } finally {
            valueSpy.mockRestore();
        }
    });

    it('refuses malformed fragment span and loop copy descriptors', () => {
        midiStore.set({
            notesByClipId: { 'source-a': [note('n-1', 1, 60)] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const badDescriptors = [
            { sourceClipId: 'source-a', targetClipId: 'frag-1', fragmentStartBeat: 0 },
            { sourceClipId: 'source-a', targetClipId: 'frag-1', fragmentEndBeat: 4 },
            { sourceClipId: 'source-a', targetClipId: 'frag-1', fragmentStartBeat: Number.NaN, fragmentEndBeat: 4 },
            {
                sourceClipId: 'source-a',
                targetClipId: 'frag-1',
                fragmentStartBeat: Number.NEGATIVE_INFINITY,
                fragmentEndBeat: 4,
            },
            {
                sourceClipId: 'source-a',
                targetClipId: 'frag-1',
                fragmentStartBeat: 0,
                fragmentEndBeat: Number.POSITIVE_INFINITY,
            },
            { sourceClipId: 'source-a', targetClipId: 'frag-1', fragmentStartBeat: 4, fragmentEndBeat: 4 },
            { sourceClipId: 'source-a', targetClipId: 'frag-1', fragmentStartBeat: 6, fragmentEndBeat: 4 },
            {
                sourceClipId: 'source-a',
                targetClipId: 'frag-1',
                loopEnabled: 'true' as unknown as boolean,
            },
            { sourceClipId: 'source-a', targetClipId: 'frag-1', loopEnabled: true, loopLength: 0 },
            { sourceClipId: 'source-a', targetClipId: 'frag-1', loopEnabled: true, loopLength: -4 },
            { sourceClipId: 'source-a', targetClipId: 'frag-1', loopEnabled: true, loopLength: Number.NaN },
            {
                sourceClipId: 'source-a',
                targetClipId: 'frag-1',
                loopEnabled: true,
                loopLength: Number.POSITIVE_INFINITY,
            },
            { sourceClipId: 'source-a', targetClipId: 'frag-1', midiOffsetBeats: Number.NaN },
            { sourceClipId: 'source-a', targetClipId: 'frag-1', loopOriginBeat: Number.POSITIVE_INFINITY },
            { sourceClipId: 'source-a', targetClipId: 'frag-1', muted: 'yes' as unknown as boolean },
        ];
        for (const descriptor of badDescriptors) {
            expect(
                prepareMidiClipFanOutState({
                    sourceClipIds: ['source-a'],
                    copies: [descriptor],
                })
            ).toBeNull();
        }
    });

    it('refuses a malformed frozenSource or one carrying an identity-dependent probability note', () => {
        midiStore.set(EMPTY_STATE);
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-1',
                        frozenSource: {
                            sourceClipId: 'orig-clip',
                            rows: {
                                notes: { present: true, value: [note('n-prob', 1, 60, 50)] },
                                controlChanges: { present: false, value: [] },
                                pitchBends: { present: false, value: [] },
                            },
                            sourceEntryBeat: 0,
                            sourceEndBeat: 4,
                            phaseHeadBeat: 0,
                            passLengthBeats: 4,
                        },
                    },
                ],
            })
        ).toBeNull();

        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-1',
                        frozenSource: {
                            sourceClipId: '',
                            rows: {
                                notes: { present: false, value: [] },
                                controlChanges: { present: false, value: [] },
                                pitchBends: { present: false, value: [] },
                            },
                            sourceEntryBeat: 0,
                            sourceEndBeat: 4,
                            phaseHeadBeat: 0,
                            passLengthBeats: 4,
                        },
                    },
                ],
            })
        ).toBeNull();
    });

    it('allows mid-loop readEndBeat looped fragments when only non-lift CCs sit on readEndBeat and drops those CCs', () => {
        midiStore.set(EMPTY_STATE);
        const midLoopNonLiftSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: { present: true, value: [note('n-1', 1, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-inside', controller: 1, value: 40, beat: 1, channel: 0 },
                        // Non-lift CCs on readEndBeat (3) are NOT closing pedal lifts: must not refuse, must be dropped.
                        { id: 'cc-mod-end', controller: 1, value: 100, beat: 3, channel: 0 },
                        { id: 'cc-press-end', controller: 64, value: 127, beat: 3, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readEndBeat: 3,
        };

        const plan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-mid-nonlift',
                    frozenSource: midLoopNonLiftSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 7,
                    loopEnabled: true,
                    loopLength: 4,
                },
            ],
        });
        expect(plan).not.toBeNull();
        expect(plan!.next.clips[1]!.data.controlChanges.value).toMatchObject([{ controller: 1, value: 40, beat: 1 }]);
    });

    it('caps looped frozen take notes to loopLength before clipping to readStartBeat so no phantom wrapped tails appear', () => {
        midiStore.set(EMPTY_STATE);
        const longLoopedNoteSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [
                        {
                            ...note('n-long', 0, 60),
                            duration: 6,
                            expression: {
                                pressure: [
                                    { offsetBeats: 1, value: 50 },
                                    { offsetBeats: 5, value: 110 },
                                ],
                            },
                        },
                    ],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 3,
        };

        // [0, 8) looped at loopLength 4 with readStartBeat 3 and note [0, 6):
        // pre-flatten caps note to [0, 4) then clips to [3, 4), playing [3, 4) and [7, 8) only.
        const plan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-loop-capped',
                    frozenSource: longLoopedNoteSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 8,
                    loopEnabled: true,
                    loopLength: 4,
                },
            ],
        });
        expect(plan).not.toBeNull();
        const storedNotes = plan!.next.clips[1]!.data.notes.value;
        expect(storedNotes).toMatchObject([{ pitch: 60, startBeat: 3, duration: 1, pressure: 50 }]);
        expect(storedNotes[0]!.expression).toBeUndefined();

        const played = projectMidiClipPlayback({
            notes: storedNotes,
            controlChanges: [],
            clip: { id: 'frag-loop-capped', startBeat: 0, endBeat: 8, loopEnabled: true, loopLength: 4 },
        });
        expect(played.notes.map(({ pitch, startBeat, duration }) => ({ pitch, startBeat, duration }))).toEqual([
            { pitch: 60, startBeat: 3, duration: 1 },
            { pitch: 60, startBeat: 7, duration: 1 },
        ]);
    });

    it('refuses when flattening a frozen take would invert note-own vs channel pitch-bend ownership at the head', () => {
        midiStore.set(EMPTY_STATE);

        // Case A: unbounded frozen take enters projectRowsAtSourceHead via pre-head RPN.
        // Pre-flatten: channel bend at beat 1 < note own bend at beat 2 -> bendOwner = 'note'.
        // Post-flatten: channel bend collapses to headBeat 4 > note own bend at beat 2 -> would flip to 'channel'.
        const caseASource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-own', 2, 60), duration: 4, pitchBend: 2000 }],
                },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'rpn-msb', controller: 101, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn-lsb', controller: 100, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn-data', controller: 6, value: 12, beat: 1, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-earlier', value: -4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-case-a',
                        frozenSource: caseASource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).toBeNull();

        // Case B: bounded frozen take crops crossing note to readStartBeat (4).
        // Pre-flatten: channel bend at beat 3 > note own bend at beat 2 -> bendOwner = 'channel'.
        // Post-flatten: cropped note moves to beat 4 >= channel bend at beat 3 -> would flip to 'note'.
        const caseBSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-own', 2, 60), duration: 4, pitchBend: 2000 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-later', value: -4096, beat: 3, channel: 0 }],
                },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 4,
            passLengthBeats: 4,
            readStartBeat: 4,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-case-b',
                        frozenSource: caseBSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).toBeNull();

        // Non-inverting control: channel bend at beat 1 < note own bend at beat 2, bounded at readStartBeat 4,
        // no RPNs -> note owns bend both before (1 < 2) and after (1 < 4), so flatten succeeds.
        const controlSource = {
            ...caseBSource,
            rows: {
                ...caseBSource.rows,
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-before-note', value: -4096, beat: 1, channel: 0 }],
                },
            },
        };
        const controlPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-control',
                    frozenSource: controlSource,
                    fragmentStartBeat: 4,
                    fragmentEndBeat: 8,
                },
            ],
        });
        expect(controlPlan).not.toBeNull();
        expect(controlPlan!.next.clips[1]!.data.notes.value).toMatchObject([
            { pitch: 60, startBeat: 4, duration: 2, pitchBend: 2000 },
        ]);
    });

    it('ignores float-overshoot zero-length trailing repeats on non-dyadic looped spans', () => {
        midiStore.set(EMPTY_STATE);
        const nonDyadicSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: { present: true, value: [note('n-1', 0.02, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 0.02, channel: 0 },
                        { id: 'cc-lift', controller: 64, value: 0, beat: 0.1, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 0.1,
            phaseHeadBeat: 0.1,
            passLengthBeats: 0.1,
            readEndBeat: 0.1,
        };

        // 0.4 - 0.1 = 0.30000000000000004 produces a 0-length 4th repeat [0.4, 0.4) before filtering.
        // Filtering overshoot repeats keeps the 3 real repeats and preserves the closing pedal lift at 0.1.
        const threeRepeatPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-non-dyadic-3',
                    frozenSource: nonDyadicSource,
                    fragmentStartBeat: 0.1,
                    fragmentEndBeat: 0.4,
                    loopEnabled: true,
                    loopLength: 0.1,
                },
            ],
        });
        expect(threeRepeatPlan).not.toBeNull();
        const ccs3 = threeRepeatPlan!.next.clips[1]!.data.controlChanges.value;
        expect(ccs3).toMatchObject([
            { controller: 64, value: 127, beat: 0.02 },
            { controller: 64, value: 0, beat: 0.1 },
        ]);
        const played3 = projectClipControllerEvents({
            controlChanges: ccs3,
            clip: { startBeat: 0.1, endBeat: 0.4, loopEnabled: true, loopLength: 0.1 },
            fromBeat: 0,
            toBeat: 1,
        });
        expect(played3.filter((move) => move.closesClip)).toMatchObject([{ controller: 64, value: 0, beat: 0.4 }]);
        expect(played3.filter((move) => !move.closesClip)).toHaveLength(3);

        // 0.4 - 0.3 = 0.10000000000000003 is a single repeat; filtering overshoot keeps repeats.length === 1
        // and preserves the closing lift at 0.1.
        const singleRepeatSource = { ...nonDyadicSource, phaseHeadBeat: 0.3 };
        const singleRepeatPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-non-dyadic-1',
                    frozenSource: singleRepeatSource,
                    fragmentStartBeat: 0.3,
                    fragmentEndBeat: 0.4,
                    loopEnabled: true,
                    loopLength: 0.1,
                },
            ],
        });
        expect(singleRepeatPlan).not.toBeNull();
        expect(singleRepeatPlan!.next.clips[1]!.data.controlChanges.value).toMatchObject([
            { controller: 64, value: 127, beat: 0.02 },
            { controller: 64, value: 0, beat: 0.1 },
        ]);
    });

    it('refuses wrapped loop-end note tails and earlier-pass folded notes whose bend ownership would invert', () => {
        midiStore.set(EMPTY_STATE);

        // Wrapped loop-end tail inversion: [4, 12) looped at loopLength 4 (loopEnd = 8), note [7, 9)
        // wraps onto beat 4 with shifted own bend at 3. Pre-flatten: pb at 1 < 3 (note wins).
        // Post-flatten: pre-head RPN collapses pb onto beat 4 > 3 (channel wins) -> must refuse.
        const wrappedTailInversionSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-wrap', 7, 60), duration: 2, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'rpn-msb', controller: 101, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn-lsb', controller: 100, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn-data', controller: 6, value: 12, beat: 1, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-early', value: -4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-wrap-invert',
                        frozenSource: wrappedTailInversionSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 12,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();

        // Earlier-pass folded note cropped by readStartBeat < fragmentStartInSource:
        // [4, 12) looped at loopLength 4, readStartBeat: 3, note [1, 3.5) with pitchBend: 2000
        // folds onto [7, 7.5) with own bend at 5 vs pb-mid at 6 (channel wins before, note wins after).
        const foldedReadStartInversionSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-folded', 1, 60), duration: 2.5, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-mid', value: -4096, beat: 6, channel: 0 }],
                },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 4,
            passLengthBeats: 4,
            readStartBeat: 3,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-folded-invert',
                        frozenSource: foldedReadStartInversionSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 12,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();
    });

    it('refuses looped frozen takes when readStartBeat pushes an audible wrapped note tail past loopLength', () => {
        midiStore.set(EMPTY_STATE);
        const droppedWrappedTailSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-cross', 3, 60), duration: 3 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readStartBeat: 5,
            readEndBeat: 7,
        };

        // Pre-flatten wrapped window plays [5, 6) at [1, 2) and [5, 6); storing startBeat: 5
        // on a loopLength: 4 clip would be dropped by isBeatInClipLoopWindow into silence.
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-dropped-wrap',
                        frozenSource: droppedWrappedTailSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 8,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();
    });

    it('does not loop-cap notes on non-looped bounded frozen takes and respects single-repeat partial-loop empty bounds', () => {
        midiStore.set(EMPTY_STATE);

        // Non-looped fragment [4, 6) (length 2) with readStartBeat: 4 and note [0, 5):
        // must NOT cap duration to 2 (which would drop [0, 2) before readStartBeat 4); keeps [4, 5).
        const nonLoopedLongNoteSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: { present: true, value: [{ ...note('n-long', 0, 60), duration: 5 }] },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 6,
            phaseHeadBeat: 4,
            passLengthBeats: 2,
            readStartBeat: 4,
        };
        const nonLoopedPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-non-looped-long',
                    frozenSource: nonLoopedLongNoteSource,
                    fragmentStartBeat: 4,
                    fragmentEndBeat: 6,
                    loopEnabled: false,
                },
            ],
        });
        expect(nonLoopedPlan).not.toBeNull();
        expect(nonLoopedPlan!.next.clips[1]!.data.notes.value).toMatchObject([
            { pitch: 60, startBeat: 4, duration: 1 },
        ]);

        // Single-repeat partial-loop [0, 2) with loopLength: 4 and readStartBeat: 3..4:
        // repeatSpanBeats is 2 (not 4), so [0, 2) does not intersect [3, 4) -> empty controllers/bends.
        const partialLoopEmptySource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: { present: true, value: [note('n-in', 3.5, 60)] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-before', controller: 1, value: 80, beat: 1, channel: 0 }],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-before', value: 1024, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 3,
            readEndBeat: 4,
        };
        const partialEmptyPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-partial-empty',
                    frozenSource: partialLoopEmptySource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 2,
                    loopEnabled: true,
                    loopLength: 4,
                },
            ],
        });
        expect(partialEmptyPlan).not.toBeNull();
        expect(partialEmptyPlan!.next.clips[1]!.data.controlChanges.value).toEqual([]);
        expect(partialEmptyPlan!.next.clips[1]!.data.pitchBends.value).toEqual([]);
    });

    it('tracks expression.pitchBend points and channelScoped pitch bends accurately during bend-owner checks', () => {
        midiStore.set(EMPTY_STATE);

        // Expression-only own bend (no scalar pitchBend): point at 2 + 0.5 = 2.5 beats > pb at 1 -> note wins pre-flatten,
        // but pre-head RPN collapses pb onto 4 > 2.5 -> channel wins post-flatten -> must refuse.
        const exprInversionSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [
                        {
                            ...note('n-expr-only', 2, 60),
                            duration: 4,
                            expression: { pitchBend: [{ offsetBeats: 0.5, value: 3000 }] },
                        },
                    ],
                },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'rpn-msb', controller: 101, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn-lsb', controller: 100, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn-data', controller: 6, value: 12, beat: 1, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-1', value: -4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-expr-invert',
                        frozenSource: exprInversionSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).toBeNull();

        // Scalar pitchBend at 2 + expression point at 2 + 1.5 = 3.5 > channel bend at 3 with readStartBeat: 4:
        // note wins both before (3 < 3.5) and after (3 < 4) -> non-inverting, flattens cleanly.
        const exprPreservedSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [
                        {
                            ...note('n-expr-keep', 2, 60),
                            duration: 4,
                            pitchBend: 2000,
                            expression: { pitchBend: [{ offsetBeats: 1.5, value: 3000 }] },
                        },
                    ],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-3', value: -4096, beat: 3, channel: 0 }],
                },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 4,
            passLengthBeats: 4,
            readStartBeat: 4,
        };
        const exprKeepPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-expr-keep',
                    frozenSource: exprPreservedSource,
                    fragmentStartBeat: 4,
                    fragmentEndBeat: 8,
                },
            ],
        });
        expect(exprKeepPlan).not.toBeNull();
        expect(exprKeepPlan!.next.clips[1]!.data.notes.value).toMatchObject([
            { pitch: 60, startBeat: 4, duration: 2, pitchBend: 3000 },
        ]);

        // channelScoped: true pitch bend on channel 1 does not reach channel 0 crossing note -> flattens cleanly.
        const foreignScopedBendSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-ch0', 2, 60), duration: 4, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-ch1', value: -4096, beat: 3, channel: 1, channelScoped: true }],
                },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 4,
            passLengthBeats: 4,
            readStartBeat: 4,
        };
        const scopedPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-foreign-scoped',
                    frozenSource: foreignScopedBendSource,
                    fragmentStartBeat: 4,
                    fragmentEndBeat: 8,
                },
            ],
        });
        expect(scopedPlan).not.toBeNull();
        expect(scopedPlan!.next.clips[1]!.data.notes.value).toMatchObject([
            { pitch: 60, startBeat: 4, duration: 2, pitchBend: 2000, channel: 0 },
        ]);

        // Unscoped positive control: omitting channelScoped on channel 1 reaches channel 0 crossing note,
        // inverting channel (3 > 2) to note (3 < 4) -> must refuse.
        const unscopedBendSource = {
            ...foreignScopedBendSource,
            rows: {
                ...foreignScopedBendSource.rows,
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-ch1-unscoped', value: -4096, beat: 3, channel: 1 }],
                },
            },
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-unscoped-invert',
                        frozenSource: unscopedBendSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).toBeNull();

        // Post-atBeat expression point cutoff: expression point at 2 + 3 = 5 (> headBeat 4) must NOT
        // mask the inversion at headBeat 4 (scalar own bend at 2 < channel bend at 3 -> must refuse).
        const postHeadExprSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [
                        {
                            ...note('n-expr-late', 2, 60),
                            duration: 4,
                            pitchBend: 2000,
                            expression: { pitchBend: [{ offsetBeats: 3, value: 3000 }] },
                        },
                    ],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-3', value: -4096, beat: 3, channel: 0 }],
                },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 4,
            passLengthBeats: 4,
            readStartBeat: 4,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-expr-late-invert',
                        frozenSource: postHeadExprSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).toBeNull();
    });

    it('refuses earlier-pass wrapped tails and Repeat 1+ trailing-pass bend inversions while allowing truncated non-wrapping notes', () => {
        midiStore.set(EMPTY_STATE);

        // Earlier-pass wrapped tail A (unbounded + pre-head RPN):
        // [8, 16) loopLength 4, note [3, 5) wraps onto beat 8 with own bend at 7.
        // Pre-flatten: pb-early at 1 < 7 (note). Post-flatten: RPN collapses pb onto 8 > 7 (channel) -> refuse.
        const earlierPassUnboundedSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-early-wrap', 3, 60), duration: 2, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'rpn-msb', controller: 101, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn-lsb', controller: 100, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn-data', controller: 6, value: 12, beat: 1, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-early', value: -4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 8,
            sourceEndBeat: 12,
            phaseHeadBeat: 8,
            passLengthBeats: 4,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-early-wrap-a',
                        frozenSource: earlierPassUnboundedSource,
                        fragmentStartBeat: 8,
                        fragmentEndBeat: 16,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();

        // Earlier-pass wrapped tail B (bounded readStartBeat: 3, zero RPNs):
        // [8, 16) loopLength 4, note [1, 5) wraps onto [8, 9) with own bend at 5 vs pb at 6 (channel).
        // Post-flatten: cropped note [3, 5) wraps with own bend at 7 vs pb at 6 (note) -> refuse.
        const earlierPassBoundedSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-early-bounded', 1, 60), duration: 4, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-6', value: -4096, beat: 6, channel: 0 }],
                },
            },
            sourceEntryBeat: 8,
            sourceEndBeat: 12,
            phaseHeadBeat: 8,
            passLengthBeats: 4,
            readStartBeat: 3,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-early-wrap-b',
                        frozenSource: earlierPassBoundedSource,
                        fragmentStartBeat: 8,
                        fragmentEndBeat: 16,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();

        // Non-wrapping readEndBeat truncation control (M4):
        // [4, 12) loopLength 4, readEndBeat: 8 truncates [7, 9) to [7, 8) before the loop seam,
        // so no tail wraps onto beat 4; pre-head RPN + pb at 1 does NOT invert [7, 8) -> flattens cleanly.
        const truncatedAtSeamSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-trunc', 7, 60), duration: 2, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'rpn-msb', controller: 101, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn-lsb', controller: 100, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn-data', controller: 6, value: 12, beat: 1, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-early', value: -4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readEndBeat: 8,
        };
        const truncatedPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-trunc-at-seam',
                    frozenSource: truncatedAtSeamSource,
                    fragmentStartBeat: 4,
                    fragmentEndBeat: 12,
                    loopEnabled: true,
                    loopLength: 4,
                },
            ],
        });
        expect(truncatedPlan).not.toBeNull();
        expect(truncatedPlan!.next.clips[1]!.data.notes.value).toMatchObject([
            { pitch: 60, startBeat: 7, duration: 1, pitchBend: 2000 },
        ]);

        // Repeat 1+ trailing-pass bend inversion A (crossing headBeat):
        // [4, 12) loopLength 4, readStartBeat: 6, note [3, 7), pb-late at 7.5.
        // On Repeat 1, note sounds at 10 with pre own bend 7 < 7.5 (channel) vs post own bend 10 > 7.5 (note) -> refuse.
        const repeat1HeadCrossSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-r1-head', 3, 60), duration: 4, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-late', value: -4096, beat: 7.5, channel: 0 }],
                },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 4,
            passLengthBeats: 4,
            readStartBeat: 6,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-r1-head-invert',
                        frozenSource: repeat1HeadCrossSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 12,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();

        // Repeat 1+ trailing-pass bend inversion B (folded readStartBeat):
        // [8, 16) loopLength 4, readStartBeat: 4.5, note [3, 5), pb-late at 11.5.
        // On Repeat 1, folded note sounds at 12.5 with pre own bend 11 < 11.5 (channel) vs post 12.5 > 11.5 (note) -> refuse.
        const repeat1FoldedSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-r1-fold', 3, 60), duration: 2, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-late', value: -4096, beat: 11.5, channel: 0 }],
                },
            },
            sourceEntryBeat: 8,
            sourceEndBeat: 12,
            phaseHeadBeat: 8,
            passLengthBeats: 4,
            readStartBeat: 4.5,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-r1-fold-invert',
                        frozenSource: repeat1FoldedSource,
                        fragmentStartBeat: 8,
                        fragmentEndBeat: 16,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();
    });

    it('accounts for preceding clips channel pitch bends across clip boundaries (and ignores muted preceding clips)', () => {
        midiStore.set({
            notesByClipId: { 'clip-0': [], 'clip-1': [] },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-0': [{ id: 'pb-0', value: -4096, beat: 3.5, channel: 0 }],
            },
        });
        const laterBoundedFrozenSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-cross', 2, 60), duration: 4, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 4,
            passLengthBeats: 4,
            readStartBeat: 4,
        };

        // clip-0 [0, 4) emits pb-0 at 3.5: pre-flatten 3.5 > 2 (channel) vs post-flatten 3.5 > 4 (note) -> refuse.
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-0',
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-1',
                        frozenSource: laterBoundedFrozenSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).toBeNull();

        // Muted clip-0 emits no channel pitch bends onto clip-1 -> flattens cleanly.
        const mutedPrecedingPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['clip-0', 'clip-1'],
            copies: [
                {
                    sourceClipId: 'clip-0',
                    targetClipId: 'frag-0',
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 4,
                    muted: true,
                },
                {
                    sourceClipId: 'clip-1',
                    targetClipId: 'frag-1',
                    frozenSource: laterBoundedFrozenSource,
                    fragmentStartBeat: 4,
                    fragmentEndBeat: 8,
                },
            ],
        });
        expect(mutedPrecedingPlan).not.toBeNull();
        expect(mutedPrecedingPlan!.next.clips[3]!.data.notes.value).toMatchObject([
            { pitch: 60, startBeat: 4, duration: 2, pitchBend: 2000 },
        ]);

        // Frozen clip-0 [0, 4) collapses pb-0 from beat 1 onto readStartBeat 2 (recordedBeat 1 -> 2),
        // inverting later unbounded frozen clip-1 [4, 8) whose crossing note [1.5, 5) has own bend at 1.5 -> refuse.
        const earlierCollapsedFrozenSource = {
            sourceClipId: 'orig-0',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-0-early', value: -4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 2,
        };
        const laterUnboundedFrozenSource = {
            sourceClipId: 'orig-1',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-cross-1', 1.5, 60), duration: 3.5, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 4,
            passLengthBeats: 4,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-0',
                        frozenSource: earlierCollapsedFrozenSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-1',
                        frozenSource: laterUnboundedFrozenSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).toBeNull();
    });

    it('checks downstream non-frozen MIDI fragments for bend-owner inversions from earlier frozen takes', () => {
        const earlierCollapsedFrozenSource = {
            sourceClipId: 'orig-0',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-0-early', value: -4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 2,
        };

        // Non-frozen clip-1 [4, 8) with midiOffsetBeats: 4 and crossing note [1.5, 5.5) (pitchBend: 2000):
        // pre-flatten clip-0 bend has recordedBeat 1 < 1.5 (note), post-flatten collapses to 2 > 1.5 (channel) -> refuse.
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-nonfrozen-invert', 1.5, 60), duration: 4, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-0',
                        frozenSource: earlierCollapsedFrozenSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-1',
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                        midiOffsetBeats: 4,
                    },
                ],
            })
        ).toBeNull();

        // Non-inverting control: crossing note starts at 2.5 (> both 1 and 2) -> flattens cleanly.
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-nonfrozen-safe', 2.5, 60), duration: 3, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const safePlan = prepareMidiClipFanOutState({
            sourceClipIds: ['clip-0', 'clip-1'],
            copies: [
                {
                    sourceClipId: 'clip-0',
                    targetClipId: 'frag-0',
                    frozenSource: earlierCollapsedFrozenSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 4,
                },
                {
                    sourceClipId: 'clip-1',
                    targetClipId: 'frag-1',
                    fragmentStartBeat: 4,
                    fragmentEndBeat: 8,
                    midiOffsetBeats: 4,
                },
            ],
        });
        expect(safePlan).not.toBeNull();
        expect(safePlan!.next.clips[3]!.data.notes.value).toMatchObject([
            { pitch: 60, startBeat: 2.5, duration: 3, pitchBend: 2000 },
        ]);
    });

    it('accumulates cross-clip pitch bends in timeline order even when copies are passed out of order', () => {
        midiStore.set({
            notesByClipId: { 'clip-0': [], 'clip-1': [] },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-0': [{ id: 'pb-0', value: -4096, beat: 3.5, channel: 0 }],
            },
        });
        const laterBoundedFrozenSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-cross', 2, 60), duration: 4, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 4,
            passLengthBeats: 4,
            readStartBeat: 4,
        };

        // Later copy passed BEFORE earlier copy still detects cross-clip bend-owner inversion -> refuse.
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-1',
                        frozenSource: laterBoundedFrozenSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                    },
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-0',
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                    },
                ],
            })
        ).toBeNull();

        // When non-inverting (earlier clip muted), returned next.clips preserves caller copies order.
        const orderedPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['clip-0', 'clip-1'],
            copies: [
                {
                    sourceClipId: 'clip-1',
                    targetClipId: 'frag-1',
                    frozenSource: laterBoundedFrozenSource,
                    fragmentStartBeat: 4,
                    fragmentEndBeat: 8,
                },
                {
                    sourceClipId: 'clip-0',
                    targetClipId: 'frag-0',
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 4,
                    muted: true,
                },
            ],
        });
        expect(orderedPlan).not.toBeNull();
        expect(orderedPlan!.next.clips.map((entry) => entry.clipId)).toEqual(['clip-0', 'clip-1', 'frag-1', 'frag-0']);
    });

    it('observes post-head expression cutoff, expression-only head bends, undefined note channels, segment sorting, frozen offset carry, muted frozen carry, and penultimate loop bends', () => {
        midiStore.set(EMPTY_STATE);

        // Probe 1 (post-startBeat cutoff on unbounded frozen take):
        // Crossing note [2, 6) has scalar pitchBend at 2 + expression point at 5 (> headBeat 4).
        // Pre-head RPN collapses pb at 1 onto 4: pre 1 < 2 (note) vs post 4 > 2 (channel) -> must refuse.
        const unboundedLateExprSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [
                        {
                            ...note('n-unbounded-late-expr', 2, 60),
                            duration: 4,
                            pitchBend: 2000,
                            expression: { pitchBend: [{ offsetBeats: 3, value: 3000 }] },
                        },
                    ],
                },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'rpn-msb', controller: 101, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn-lsb', controller: 100, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn-data', controller: 6, value: 12, beat: 1, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-1', value: -4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-probe-1',
                        frozenSource: unboundedLateExprSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).toBeNull();

        // Probe 2 (expression.pitchBend traversal on unbounded frozen take):
        // Crossing note [2, 6) has NO scalar pitchBend, only expression point at offsetBeats: 2 (beat 4 === headBeat).
        // Pre-head RPN collapses pb at 1 onto 4: pre 1 < 4 (note) AND post 4 <= 4 (note) -> must succeed.
        const unboundedExprAtHeadSource = {
            ...unboundedLateExprSource,
            rows: {
                ...unboundedLateExprSource.rows,
                notes: {
                    present: true,
                    value: [
                        {
                            ...note('n-unbounded-head-expr', 2, 60),
                            duration: 4,
                            expression: { pitchBend: [{ offsetBeats: 2, value: 3000 }] },
                        },
                    ],
                },
            },
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-probe-2',
                        frozenSource: unboundedExprAtHeadSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).not.toBeNull();

        // Probe 3 (noteChannel === undefined in bendReachesNoteChannel):
        // channelScoped: true bend on channel 1 reaches a crossing note with channel: undefined -> must refuse.
        const undefinedChannelNoteSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-undef-ch', 2, 60), duration: 4, pitchBend: 2000 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-ch1-scoped', value: -4096, beat: 3, channel: 1, channelScoped: true }],
                },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 4,
            passLengthBeats: 4,
            readStartBeat: 4,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-probe-3',
                        frozenSource: undefinedChannelNoteSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).toBeNull();

        // Probe 4 (compareSegments sorting when pre-flatten and post-flatten emit segments in different natural orders):
        // Unbounded looped take with wrapping note listed before earlier note:
        // projectFrozenMidiTakeWindow sorts folded notes by startBeat [n-late@0, n-early@1, n-late@3],
        // while projectClipMidiEvents keeps source order [n-late@0, n-late@3, n-early@1] -> must succeed.
        const unsortedSegmentsSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [
                        { ...note('n-late', 3, 60), duration: 2 },
                        { ...note('n-early', 1, 64), duration: 1 },
                    ],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-mid', value: 1024, beat: 0.5, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-probe-4',
                        frozenSource: unsortedSegmentsSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 8,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).not.toBeNull();

        // Probe 5 (preceding frozen clip non-zero source offset in projectCopyPitchBends):
        // clip-0 [0, 4) reads source [8, 12) with pb at source beat 11.5 (timeline 3.5);
        // unbounded clip-1 [4, 8) crossing note [2, 6) has channel win both pre and post (3.5 > 2) -> must succeed.
        const offsetFrozenPrecedingSource = {
            sourceClipId: 'orig-offset',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-offset', value: -4096, beat: 11.5, channel: 0 }],
                },
            },
            sourceEntryBeat: 8,
            sourceEndBeat: 12,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
        };
        const unboundedCrossingLaterSource = {
            sourceClipId: 'orig-later',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-cross-later', 2, 60), duration: 4, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 4,
            passLengthBeats: 4,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-0',
                        frozenSource: offsetFrozenPrecedingSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-1',
                        frozenSource: unboundedCrossingLaterSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).not.toBeNull();

        // Probe 6 (muted preceding frozen clip must not emit preFlattenBends):
        // Muted clip-0 [0, 4) collapses pb at 1 onto 2; unbounded clip-1 [4, 8) note [0.5, 5) has own bend at 0.5.
        // Muted clip-0 emits no bends pre or post -> must succeed.
        const mutedFrozenPrecedingSource = {
            sourceClipId: 'orig-muted',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-muted', value: -4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 2,
        };
        const earlyOwnBendLaterSource = {
            sourceClipId: 'orig-early-own',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-early-own', 0.5, 60), duration: 4.5, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 4,
            passLengthBeats: 4,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-0',
                        frozenSource: mutedFrozenPrecedingSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                        muted: true,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-1',
                        frozenSource: earlyOwnBendLaterSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).not.toBeNull();

        // Probe 7 (geometry.repeats.slice(-2) penultimate full repeat bend before partial final repeat):
        // Looped clip-0 [0, 10) loopLength 4 has partial Repeat 2 [8, 10) inheriting pb at 3 from Repeat 1 (timeline 7);
        // unbounded clip-1 [10, 14) crossing note [6, 12) has channel win both pre and post (7 > 6) -> must succeed.
        const partialFinalRepeatSource = {
            sourceClipId: 'orig-looped-prev',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-penultimate', value: -4096, beat: 3, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
        };
        const afterPartialLoopSource = {
            sourceClipId: 'orig-after-loop',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-after-loop', 6, 60), duration: 6, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 10,
            sourceEndBeat: 14,
            phaseHeadBeat: 10,
            passLengthBeats: 4,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-0',
                        frozenSource: partialFinalRepeatSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 10,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-1',
                        frozenSource: afterPartialLoopSource,
                        fragmentStartBeat: 10,
                        fragmentEndBeat: 14,
                    },
                ],
            })
        ).not.toBeNull();
    });

    it('refuses wrapped tails within float tolerance of loopEndSourceBeat when readStartBeat pushes them past loopEnd', () => {
        midiStore.set(EMPTY_STATE);
        // 0.3 + 0.3 + 0.3 === 0.8999999999999999 < 0.9, so pre-flatten wraps [0.9, 1.4) onto [0, 0.5).
        // Clipped to readStartBeat: 0.9, the stored note starts at 0.9 >= loopLength (0.9) and would drop to silence.
        const ulpWrappedTailSource = {
            sourceClipId: 'orig-ulp-tail',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-ulp-tail', 0.3 + 0.3 + 0.3, 60), duration: 0.5 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 0.9,
            phaseHeadBeat: 0,
            passLengthBeats: 0.9,
            readStartBeat: 0.9,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-ulp-tail',
                        frozenSource: ulpWrappedTailSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 1.8,
                        loopEnabled: true,
                        loopLength: 0.9,
                    },
                ],
            })
        ).toBeNull();
    });

    it('honors loopOriginBeat on preceding non-frozen clips, ownBends masking, Pass-1 wrapped inversions, and muted downstream non-frozen clips', () => {
        // 1. Preceding looped non-frozen clip with loopOriginBeat: 0 projects pb at content beat 1.5
        // with recordedBeat = 5.5 (inside (4, 9)), whereas dropping loopOriginBeat puts recordedBeat = 1.5 (< 4).
        midiStore.set({
            notesByClipId: { 'clip-0': [], 'clip-1': [] },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-0': [{ id: 'pb-anchored', value: -4096, beat: 1.5, channel: 0 }],
            },
        });
        const anchoredLaterFrozenSource = {
            sourceClipId: 'orig-anchored-later',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-cross-9', 4, 60), duration: 7, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 9,
            sourceEndBeat: 13,
            phaseHeadBeat: 9,
            passLengthBeats: 4,
            readStartBeat: 9,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-anchored-0',
                        fragmentStartBeat: 6,
                        fragmentEndBeat: 9,
                        midiOffsetBeats: 6,
                        loopEnabled: true,
                        loopLength: 4,
                        loopOriginBeat: 0,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-anchored-1',
                        frozenSource: anchoredLaterFrozenSource,
                        fragmentStartBeat: 9,
                        fragmentEndBeat: 13,
                    },
                ],
            })
        ).toBeNull();

        // 2. Downstream non-frozen clip's own channel bend at beat 4 masks the earlier frozen clip's
        // collapsed bend (1 -> 2), so channel owns the crossing note [1.5, 5.5) both pre and post -> must succeed.
        const earlierCollapsedSource = {
            sourceClipId: 'orig-collapsed-0',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-0-early', value: -4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 2,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-masked', 1.5, 60), duration: 4, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-1': [{ id: 'pb-own-mask', value: 2048, beat: 4, channel: 0 }],
            },
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-mask-0',
                        frozenSource: earlierCollapsedSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-mask-1',
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                        midiOffsetBeats: 4,
                    },
                ],
            })
        ).not.toBeNull();

        // 3. Downstream looped non-frozen clip [4, 10) (loopOriginBeat: 2, loopLength: 4) with overlapping earlier
        // frozen clip [0, 5) collapsing pb from 2 onto 4.5: Pass 0 [4, 6) sees no bend at beat 4, while Pass 1 [6, 10)
        // wraps onto beat 6 with ownBendBeat = 2.5 (pre 2 < 2.5 vs post 4.5 > 2.5) -> must refuse.
        const overlappingCollapsedSource = {
            sourceClipId: 'orig-overlap-0',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-overlap', value: -4096, beat: 2, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 5,
            phaseHeadBeat: 0,
            passLengthBeats: 5,
            readStartBeat: 4.5,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-pass1-wrap', 2.5, 60), duration: 4, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-pass1-0',
                        frozenSource: overlappingCollapsedSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 5,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-pass1-1',
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 10,
                        midiOffsetBeats: 4,
                        loopEnabled: true,
                        loopLength: 4,
                        loopOriginBeat: 2,
                    },
                ],
            })
        ).toBeNull();

        // 4. Muted downstream non-frozen clip still enforces bend-owner parity (consistent with muted frozen targets).
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-muted-downstream', 1.5, 60), duration: 4, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-muted-down-0',
                        frozenSource: earlierCollapsedSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-muted-down-1',
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                        midiOffsetBeats: 4,
                        muted: true,
                    },
                ],
            })
        ).toBeNull();
    });

    it('collects all pre-flatten repeats symmetrically, checks overlapping later-starting clips, and extends past Pass 1 on overlapping external bends', () => {
        // 1A. Lossless overlapping 3-repeat frozen take [0, 12) (loopLength: 4) + [2, 4) non-frozen clip:
        // Repeat 0 emits pb at beat 1 both pre and post (uncollapsed). Slicing pre bends to (-2) would drop
        // Repeat 0 and spuriously refuse clip-1's crossing note [0, 3) -> must succeed.
        const threeRepeatLosslessSource = {
            sourceClipId: 'orig-3rep-lossless',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-r0', value: -4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-overlap-ok', 0, 60), duration: 3, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-3rep-ok-0',
                        frozenSource: threeRepeatLosslessSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 12,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-3rep-ok-1',
                        fragmentStartBeat: 2,
                        fragmentEndBeat: 4,
                        midiOffsetBeats: 2,
                    },
                ],
            })
        ).not.toBeNull();

        // 1B. Counterexample B: clip-neg [0, 2) has pb at 1.25 (> note ownBendBeat 1), while 3-repeat frozen
        // clip-0 [0, 12) collapses pb at 0.75 onto readStartBeat 1.5 (Repeat 0 pre 0.75 < 1 vs post 1.5 > 1).
        // Slicing pre bends to (-2) would drop Repeat 0 and fall back to clip-neg (1.25 > 1), missing the inversion -> must refuse.
        const threeRepeatCollapsedSource = {
            sourceClipId: 'orig-3rep-collapsed',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-r0-collapsed', value: -4096, beat: 0.75, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 1.5,
        };
        midiStore.set({
            notesByClipId: {
                'clip-neg': [],
                'clip-0': [],
                'clip-1': [{ ...note('n-overlap-inv', 1, 60), duration: 2, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-neg': [{ id: 'pb-neg', value: 2048, beat: 1.25, channel: 0 }],
            },
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-neg', 'clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-neg',
                        targetClipId: 'frag-neg',
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 2,
                    },
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-3rep-inv-0',
                        frozenSource: threeRepeatCollapsedSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 12,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-3rep-inv-1',
                        fragmentStartBeat: 2,
                        fragmentEndBeat: 4,
                        midiOffsetBeats: 2,
                    },
                ],
            })
        ).toBeNull();

        // 2. Overlapping later-starting clip: clip-0 [0, 8) frozen (readStartBeat: 4, note [1, 6)) overlaps
        // later-starting non-frozen clip-1 [2, 6) carrying pb at timeline beat 3 (pre 3 > 1 channel vs post 3 < 4 note).
        // Two-pass bend collection catches the inversion even though clip-1 starts after clip-0 -> must refuse.
        const earlierWideFrozenSource = {
            sourceClipId: 'orig-wide-0',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-wide-cross', 1, 60), duration: 5, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readStartBeat: 4,
        };
        midiStore.set({
            notesByClipId: { 'clip-0': [], 'clip-1': [] },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-1': [{ id: 'pb-later-start', value: -4096, beat: 3, channel: 0 }],
            },
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-wide-0',
                        frozenSource: earlierWideFrozenSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 8,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-later-start-1',
                        fragmentStartBeat: 2,
                        fragmentEndBeat: 6,
                        midiOffsetBeats: 2,
                    },
                ],
            })
        ).toBeNull();

        // 3. Pass-2 overlap inversion (both non-frozen AND frozen 3-pass clip-1 [4, 16) loopLength: 4):
        // clip-0 [0, 11) collapses pb at 2 onto readStartBeat 10.5. Passes 0 ([4, 8)) and 1 ([8, 12)) only start
        // segments at beats 4, 5, 8, 9 (< 10.5), while Pass 2 wraps onto beat 12 with ownBendBeat 9
        // (pre 2 < 9 note vs post 10.5 > 9 channel) -> both non-frozen and frozen clip-1 must refuse.
        const pass2ExternalSource = {
            sourceClipId: 'orig-pass2-ext',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-pass2-ext', value: -4096, beat: 2, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 11,
            phaseHeadBeat: 0,
            passLengthBeats: 11,
            readStartBeat: 10.5,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-pass2-nf', 5, 60), duration: 4, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-pass2-ext-0',
                        frozenSource: pass2ExternalSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 11,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-pass2-nf-1',
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 16,
                        midiOffsetBeats: 4,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();

        const pass2FrozenTargetSource = {
            sourceClipId: 'orig-pass2-frozen',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-pass2-fr', 5, 60), duration: 4, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 4,
            passLengthBeats: 4,
        };
        midiStore.set(EMPTY_STATE);
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-pass2-ext-0',
                        frozenSource: pass2ExternalSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 11,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-pass2-fr-1',
                        frozenSource: pass2FrozenTargetSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 16,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();
    });

    it('refuses non-empty sub-tolerance frozen control/bend windows and micro-fragments while allowing empty ones', () => {
        midiStore.set(EMPTY_STATE);

        // readStartBeat: 4 - 5e-10 on [0, 4) leaves a strictly non-empty sub-tolerance window [4 - 5e-10, 4):
        // pre-flatten emits carried CC 64 / pitch bend at headBeat, whereas post-flatten would drop them -> refuse.
        const subTolCcSource = {
            sourceClipId: 'orig-subtol-cc',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-sustain', controller: 64, value: 127, beat: 1, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 4 - 5e-10,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-subtol-cc',
                        frozenSource: subTolCcSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                    },
                ],
            })
        ).toBeNull();

        const subTolBendSource = {
            ...subTolCcSource,
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-carry', value: 2048, beat: 1, channel: 0 }],
                },
            },
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-subtol-pb',
                        frozenSource: subTolBendSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                    },
                ],
            })
        ).toBeNull();

        // Same sub-tolerance window with NO CCs or pitch bends emits nothing pre-flatten -> succeeds with empty rows.
        const subTolEmptySource = {
            ...subTolCcSource,
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
        };
        const subTolEmptyPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-subtol-empty',
                    frozenSource: subTolEmptySource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 4,
                },
            ],
        });
        expect(subTolEmptyPlan).not.toBeNull();
        expect(subTolEmptyPlan!.next.clips[1]!.data.controlChanges.value).toEqual([]);
        expect(subTolEmptyPlan!.next.clips[1]!.data.pitchBends.value).toEqual([]);

        // Unlooped micro-fragment [0, 5e-10) carrying CC 64 at beat -1: Pass 0 must stay retained and refuse.
        const microFragmentSource = {
            sourceClipId: 'orig-micro-frag',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-micro', controller: 64, value: 127, beat: -1, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-micro-cc',
                        frozenSource: microFragmentSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 5e-10,
                    },
                ],
            })
        ).toBeNull();
    });

    it('preserves clipOrder tie-breaking on same-beat overlapping bends', () => {
        // Copy 0 (clipOrder 0): looped [0, 4) midiOffsetBeats: 1, loopLength: 2, pb0 at 0.2 (Pass 1 carries onto beat 2
        // with recordedBeat 1.2) and note [2.5, 3.5) (Pass 1 wrapped tail at beat 2 has ownBendBeat 1.5).
        // Copy 1 (clipOrder 1): frozen [2, 4) with RPN 0 at 0.5 and pb1 at 1.0 (pre beat 2 recordedBeat 1.0, post beat 2
        // recordedBeat 2.0). At beat 2, Copy 1 (clipOrder 1) outranks Copy 0 (clipOrder 0), flipping 1.0 < 1.5 -> 2.0 > 1.5.
        midiStore.set({
            notesByClipId: {
                'clip-0': [{ ...note('n-tie', 2.5, 60), duration: 1, pitchBend: 500, channel: 0 }],
                'clip-1': [],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-0': [{ id: 'pb-0-tie', value: -2048, beat: 0.2, channel: 0 }],
            },
        });
        const tieFrozenSource = {
            sourceClipId: 'orig-tie-1',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'rpn-msb', controller: 101, value: 0, beat: 0.5, channel: 0 },
                        { id: 'rpn-lsb', controller: 100, value: 0, beat: 0.5, channel: 0 },
                        { id: 'rpn-data', controller: 6, value: 12, beat: 0.5, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-1-tie', value: 4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-tie-0',
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                        midiOffsetBeats: 1,
                        loopEnabled: true,
                        loopLength: 2,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-tie-1',
                        frozenSource: tieFrozenSource,
                        fragmentStartBeat: 2,
                        fragmentEndBeat: 4,
                    },
                ],
            })
        ).toBeNull();
    });

    it('refuses partial final repeats, dropped trailing float-overshoot repeats, and closing-only sub-tolerance repeats that emit controls', () => {
        midiStore.set(EMPTY_STATE);

        // 1. Partial final repeat narrower than SAME_BEAT_TOLERANCE: [0, 6 + 5e-10) loopLength 4, readStartBeat 2,
        // carried CC 64 at 1. Repeat 0 [0, 4) is normal, while Repeat 1 [4, 6 + 5e-10) emits carried CC 64 pre-flatten -> refuse.
        const partialSubTolSource = {
            sourceClipId: 'orig-partial-subtol',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-partial', controller: 64, value: 127, beat: 1, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 2,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-partial-subtol',
                        frozenSource: partialSubTolSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 6 + 5e-10,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();

        // 2. Sub-SAME_BEAT_TOLERANCE trailing repeat (> LOOP_MODULO_NOISE_TOLERANCE) emitting controls:
        // [0.2, 1.1 + 5e-10) loopLength 0.3 has Repeat 3 starting at 1.1 < 1.1 + 5e-10.
        // Because countPasses uses LOOP_MODULO_NOISE_TOLERANCE, both pre-flatten and post-flatten keep Repeat 3
        // and emit carried CC 64 at [0.2, 0.5, 0.8, 1.1] identically -> lossless flatten.
        const overshootEmittingSource = {
            sourceClipId: 'orig-overshoot-emit',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-carry', controller: 64, value: 127, beat: 0.5, channel: 0 },
                        { id: 'cc-lift', controller: 64, value: 0, beat: 1.1, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 1,
            sourceEndBeat: 1.3,
            phaseHeadBeat: 0.2,
            passLengthBeats: 1,
        };
        const overshootPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-overshoot-emit',
                    frozenSource: overshootEmittingSource,
                    fragmentStartBeat: 0.2,
                    fragmentEndBeat: 1.1 + 5e-10,
                    loopEnabled: true,
                    loopLength: 0.3,
                },
            ],
        });
        expect(overshootPlan).not.toBeNull();
        const overshootCcs = overshootPlan!.next.clips.find((c) => c.clipId === 'frag-overshoot-emit')!.data
            .controlChanges.value;
        expect(
            projectClipControllerEvents({
                controlChanges: overshootCcs,
                clip: {
                    startBeat: 0.2,
                    endBeat: 1.1 + 5e-10,
                    midiOffsetBeats: 1,
                    loopEnabled: true,
                    loopLength: 0.3,
                },
                fromBeat: 0.2,
                toBeat: 1.1 + 5e-10,
            })
                .filter((event) => event.value === 127)
                .map((event) => event.beat)
        ).toEqual([0.2, 0.5, 0.8, 0.2 + 3 * 0.3]);
        // Exact decimal multiple [0.2, 1.1) drops the 1.11e-16 float-overshoot repeat and flattens losslessly.
        const exactOvershootPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-overshoot-exact',
                    frozenSource: overshootEmittingSource,
                    fragmentStartBeat: 0.2,
                    fragmentEndBeat: 1.1,
                    loopEnabled: true,
                    loopLength: 0.3,
                },
            ],
        });
        expect(exactOvershootPlan).not.toBeNull();
        const exactOvershootCcs = exactOvershootPlan!.next.clips.find((c) => c.clipId === 'frag-overshoot-exact')!.data
            .controlChanges.value;
        expect(
            projectClipControllerEvents({
                controlChanges: exactOvershootCcs,
                clip: {
                    startBeat: 0.2,
                    endBeat: 1.1,
                    midiOffsetBeats: 1,
                    loopEnabled: true,
                    loopLength: 0.3,
                },
                fromBeat: 0.2,
                toBeat: 1.1,
            })
                .filter((e) => e.value === 127)
                .map((e) => e.beat)
        ).toEqual([0.2, 0.5, 0.8]);

        // 3. Looped [0, 8) loopLength 4, readStartBeat 4 - 5e-10, readEndBeat 4, ONLY closing pedal lift at 4:
        // Repeat 0 emits nothing, while Repeat 1 (last) emits closingControlChanges -> refuses (kills P12 & P13).
        const closingOnlySubTolSource = {
            sourceClipId: 'orig-closing-subtol',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-closing-only', controller: 64, value: 0, beat: 4, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 4 - 5e-10,
            readEndBeat: 4,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-closing-subtol',
                        frozenSource: closingOnlySubTolSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 8,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();
    });

    it('matches exact closing-line equality on non-dyadic and sub-tolerance readEndBeat, refuses sub-tolerance wrapped tails (P9), and ignores loopOriginBeat on frozen copies (P18)', () => {
        midiStore.set(EMPTY_STATE);

        // 1. Non-dyadic closing line: 4.1 + (0.2 - 0.1) is within SAME_BEAT_TOLERANCE of 4.2, so both
        // pre-flatten and post-flatten preserve the closing pedal lift at 4.1 -> 4.2.
        const nonDyadicClosingSource = {
            sourceClipId: 'orig-nondyadic-close',
            rows: {
                notes: { present: true, value: [note('n-1', 1, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 1, channel: 0 },
                        { id: 'cc-lift', controller: 64, value: 0, beat: 4.1, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0.1,
            sourceEndBeat: 4.1,
            phaseHeadBeat: 0.2,
            passLengthBeats: 4,
            readEndBeat: 4.1,
        };
        const nonDyadicClosingPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-nondyadic-close',
                    frozenSource: nonDyadicClosingSource,
                    fragmentStartBeat: 0.2,
                    fragmentEndBeat: 4.2,
                },
            ],
        });
        expect(nonDyadicClosingPlan).not.toBeNull();
        expect(nonDyadicClosingPlan!.next.clips[1]!.data.controlChanges.value).toMatchObject([
            { controller: 64, value: 127, beat: 1 },
            { controller: 64, value: 0, beat: 4.1 },
        ]);

        // 2. Sub-tolerance readEndBeat: 4 - 5e-10 is within SAME_BEAT_TOLERANCE of 4, so both pre-flatten
        // and post-flatten preserve the closing pedal lift at 4 - 5e-10 -> 4.
        const subTolClosingSource = {
            sourceClipId: 'orig-subtol-close',
            rows: {
                notes: { present: true, value: [note('n-1', 1, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 1, channel: 0 },
                        { id: 'cc-lift', controller: 64, value: 0, beat: 4 - 5e-10, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readEndBeat: 4 - 5e-10,
        };
        const subTolClosingPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-subtol-close',
                    frozenSource: subTolClosingSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 4,
                },
            ],
        });
        expect(subTolClosingPlan).not.toBeNull();
        expect(subTolClosingPlan!.next.clips[1]!.data.controlChanges.value).toMatchObject([
            { controller: 64, value: 127, beat: 1 },
            { controller: 64, value: 0, beat: 4 - 5e-10 },
        ]);

        // 3. P9: readStartBeat inside (loopEndSourceBeat - SAME_BEAT_TOLERANCE, loopEndSourceBeat) pushes a wrapped
        // tail onto 0.9 - 5e-10 where post-flatten drops it -> must refuse.
        const p9Source = {
            sourceClipId: 'orig-p9',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-p9', 0.5, 60), duration: 0.8 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 0.9,
            phaseHeadBeat: 0,
            passLengthBeats: 0.9,
            readStartBeat: 0.9 - 5e-10,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-p9',
                        frozenSource: p9Source,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 1.8,
                        loopEnabled: true,
                        loopLength: 0.9,
                    },
                ],
            })
        ).toBeNull();

        // 4. P18: frozen copy carrying a stale loopOriginBeat: 0 must ignore loopOriginBeat when projecting
        // post-flatten bends (matching pre-flatten recordedBeat 1.5 < 4, whereas honoring loopOriginBeat would
        // project recordedBeat 5.5 > 4 and falsely refuse clip-1).
        const p18FrozenSource = {
            sourceClipId: 'orig-p18',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-p18', value: -4096, beat: 1.5, channel: 0 }],
                },
            },
            sourceEntryBeat: 6,
            sourceEndBeat: 10,
            phaseHeadBeat: 6,
            passLengthBeats: 4,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-p18', 4, 60), duration: 7, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-p18-0',
                        frozenSource: p18FrozenSource,
                        fragmentStartBeat: 6,
                        fragmentEndBeat: 9,
                        loopEnabled: true,
                        loopLength: 4,
                        loopOriginBeat: 0,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-p18-1',
                        fragmentStartBeat: 9,
                        fragmentEndBeat: 13,
                        midiOffsetBeats: 9,
                    },
                ],
            })
        ).not.toBeNull();
    });

    it('unifies closing-line parity across collapsed partial repeats, dropped overshoot repeats, non-dyadic unbounded takes, and pre-readEnd last repeats', () => {
        midiStore.set(EMPTY_STATE);

        // 1. Collapsed partial last repeat via readStartBeat: Repeat 0 plays carried CC 64 = 0 at headBeat = 2,
        // while Repeat 1 ([4, 6), visibleStart 2 >= visibleEnd 2) is empty pre-flatten; post-flatten Pass 1 would
        // emit a phantom closing lift at beat 6 -> must refuse (both carried lift at 0.5 and native lift at 2).
        for (const liftBeat of [0.5, 2]) {
            const collapsedRepeatSource = {
                sourceClipId: `orig-collapsed-${liftBeat}`,
                rows: {
                    notes: { present: true, value: [note('n-1', 2.5, 60)] },
                    controlChanges: {
                        present: true,
                        value: [
                            { id: 'cc-lift', controller: 64, value: 0, beat: liftBeat, channel: 0 },
                            { id: 'cc-press', controller: 64, value: 127, beat: 3, channel: 0 },
                        ],
                    },
                    pitchBends: { present: false, value: [] },
                },
                sourceEntryBeat: 0,
                sourceEndBeat: 4,
                phaseHeadBeat: 0,
                passLengthBeats: 4,
                readStartBeat: 2,
            };
            expect(
                prepareMidiClipFanOutState({
                    sourceClipIds: ['host-clip'],
                    copies: [
                        {
                            sourceClipId: 'host-clip',
                            targetClipId: 'frag-collapsed',
                            frozenSource: collapsedRepeatSource,
                            fragmentStartBeat: 0,
                            fragmentEndBeat: 6,
                            loopEnabled: true,
                            loopLength: 4,
                        },
                    ],
                })
            ).toBeNull();
        }
        // Positive control: replacing the lift with a non-lift press allows flattening cleanly.
        const collapsedNonLiftSource = {
            sourceClipId: 'orig-collapsed-press',
            rows: {
                notes: { present: true, value: [note('n-1', 2.5, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 0.5, channel: 0 },
                        { id: 'cc-mod', controller: 1, value: 64, beat: 3, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 2,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-collapsed-ok',
                        frozenSource: collapsedNonLiftSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 6,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).not.toBeNull();

        // 2. Dropped trailing float-overshoot repeat: [0, 8 + 5e-10) drops Repeat 2 ([8, 8 + 5e-10)), so pre-flatten
        // Repeat 1 has no closing line; post-flatten promotes Pass 1 to closing pass, so cc-lift at 4 must be filtered.
        const overshootLiftSource = {
            sourceClipId: 'orig-overshoot-lift',
            rows: {
                notes: { present: true, value: [note('n-1', 1, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 1, channel: 0 },
                        { id: 'cc-lift', controller: 64, value: 0, beat: 4, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
        };
        const overshootLiftPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-overshoot-lift',
                    frozenSource: overshootLiftSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 8 + 5e-10,
                    loopEnabled: true,
                    loopLength: 4,
                },
            ],
        });
        expect(overshootLiftPlan).not.toBeNull();
        expect(overshootLiftPlan!.next.clips[1]!.data.controlChanges.value).toMatchObject([
            { controller: 64, value: 127, beat: 1 },
        ]);

        // 3. Non-dyadic frozen take without readEndBeat (and with readEndBeat > lastRepeatEndInSource):
        // 3 + (1 - 1/3) is within SAME_BEAT_TOLERANCE of 11/3, so both pre-flatten and post-flatten preserve cc-lift at 3.
        for (const readEndBeat of [undefined, 5]) {
            const baseSource = {
                sourceClipId: `orig-nondyadic-unbounded-${readEndBeat ?? 'none'}`,
                rows: {
                    notes: { present: true, value: [note('n-1', 1, 60)] },
                    controlChanges: {
                        present: true,
                        value: [
                            { id: 'cc-press', controller: 64, value: 127, beat: 1, channel: 0 },
                            { id: 'cc-lift', controller: 64, value: 0, beat: 3, channel: 0 },
                        ],
                    },
                    pitchBends: { present: false, value: [] },
                },
                sourceEntryBeat: 1 / 3,
                sourceEndBeat: 10 / 3,
                phaseHeadBeat: 1,
                passLengthBeats: 4,
            };
            const nonDyadicUnboundedSource = readEndBeat === undefined ? baseSource : { ...baseSource, readEndBeat };
            const plan = prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-nondyadic-unbounded',
                        frozenSource: nonDyadicUnboundedSource,
                        fragmentStartBeat: 1,
                        fragmentEndBeat: 11 / 3,
                    },
                ],
            });
            expect(plan).not.toBeNull();
            expect(plan!.next.clips[1]!.data.controlChanges.value).toMatchObject([
                { controller: 64, value: 127, beat: 1 },
                { controller: 64, value: 0, beat: 3 },
            ]);
        }

        // 4. Defect 5: lastRepeat ends strictly before readEndBeat (3 < 3.5), so cc-lift at 3.5 is inaudible on
        // both repeats pre-flatten -> must NOT falsely refuse and must drop cc-lift at 3.5.
        const preReadEndLastRepeatSource = {
            sourceClipId: 'orig-pre-readend-last',
            rows: {
                notes: { present: true, value: [note('n-1', 1, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 1, channel: 0 },
                        { id: 'cc-lift', controller: 64, value: 0, beat: 3.5, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readEndBeat: 3.5,
        };
        const preReadEndPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-pre-readend',
                    frozenSource: preReadEndLastRepeatSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 7,
                    loopEnabled: true,
                    loopLength: 4,
                },
            ],
        });
        expect(preReadEndPlan).not.toBeNull();
        expect(preReadEndPlan!.next.clips[1]!.data.controlChanges.value).toMatchObject([
            { controller: 64, value: 127, beat: 1 },
        ]);
    });

    it('breaks sub-tolerance non-dyadic bend ties by clipOrder and drops sub-tolerance CCs and bends at readEndBeat (D6)', () => {
        // 1. Sub-tolerance clipOrder tie-breaking: Copy 0 emits pb-0 at 20/3 (6.666666666666667), Copy 1 (frozen)
        // emits pb-1 at 4 + (3 - 1/3) = 6.666666666666666 (1 ULP earlier). Same sample frame -> clipOrder 1 wins!
        // Pre-flatten pb-1 recordedBeat = 1 + (3 - 1/3) = 3.667 < ownBendBeat (5) -> note wins.
        // Post-flatten pb-1 recordedBeat = 6.666 > ownBendBeat (5) -> channel wins -> must refuse!
        const nonDyadicFrozenTieSource = {
            sourceClipId: 'orig-tie-1',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-1', value: -4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 1 / 3,
            sourceEndBeat: 13 / 3,
            phaseHeadBeat: 3,
            passLengthBeats: 4,
            readStartBeat: 4,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [],
                'clip-2': [{ ...note('n-tie', 5, 60), duration: 4, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-0': [{ id: 'pb-0', value: 4096, beat: 20 / 3, channel: 0 }],
                'clip-1': [],
                'clip-2': [],
            },
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1', 'clip-2'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-tie-0',
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 10,
                        midiOffsetBeats: 0,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-tie-1',
                        frozenSource: nonDyadicFrozenTieSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 10,
                    },
                    {
                        sourceClipId: 'clip-2',
                        targetClipId: 'frag-tie-2',
                        fragmentStartBeat: 7,
                        fragmentEndBeat: 10,
                        midiOffsetBeats: 7,
                    },
                ],
            })
        ).toBeNull();

        // Positive control: when Copy 2's note starts at 7 (ownBendBeat = 7 > 6.667), note wins both before & after.
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [],
                'clip-2': [{ ...note('n-tie-ok', 7, 60), duration: 2, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-0': [{ id: 'pb-0', value: 4096, beat: 20 / 3, channel: 0 }],
                'clip-1': [],
                'clip-2': [],
            },
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1', 'clip-2'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-tie-0',
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 10,
                        midiOffsetBeats: 0,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-tie-1',
                        frozenSource: nonDyadicFrozenTieSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 10,
                    },
                    {
                        sourceClipId: 'clip-2',
                        targetClipId: 'frag-tie-2',
                        fragmentStartBeat: 7,
                        fragmentEndBeat: 10,
                        midiOffsetBeats: 7,
                    },
                ],
            })
        ).not.toBeNull();

        // 2. Probe D6: non-lift CC and pitch bend within SAME_BEAT_TOLERANCE below readEndBeat must both be dropped.
        midiStore.set(EMPTY_STATE);
        const d6Source = {
            sourceClipId: 'orig-d6',
            rows: {
                notes: { present: true, value: [note('n-d6', 1, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-keep', controller: 74, value: 40, beat: 1, channel: 0 },
                        { id: 'cc-subtol-end', controller: 74, value: 99, beat: 7 - 5e-10, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [
                        { id: 'pb-keep', value: 1024, beat: 1, channel: 0 },
                        { id: 'pb-subtol-end', value: -2048, beat: 7 - 5e-10, channel: 0 },
                    ],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readEndBeat: 7,
        };
        const d6Plan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-d6',
                    frozenSource: d6Source,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 8,
                },
            ],
        });
        expect(d6Plan).not.toBeNull();
        expect(d6Plan!.next.clips[1]!.data.controlChanges.value).toMatchObject([
            { controller: 74, value: 40, beat: 1 },
        ]);
        expect(d6Plan!.next.clips[1]!.data.pitchBends.value).toMatchObject([{ value: 1024, beat: 1 }]);
    });

    it('anchors closing-line parity on lastVisibleEnd when readEndBeat sits within (0, 2 * SAME_BEAT_TOLERANCE) past it', () => {
        midiStore.set(EMPTY_STATE);

        // 1a. Silent-drop guard (both fast path and projectRowsAtSourceHead path):
        // lastVisibleEnd = 4, readEndBeat = 4 + 1.5e-9, cc-lift at 4 + 5e-10.
        // Pre-flatten emits closing lift at 4; post-flatten must retain it.
        for (const readStartBeat of [undefined, 0.5]) {
            const baseSource = {
                sourceClipId: `orig-anchor-keep-${readStartBeat ?? 'fast'}`,
                rows: {
                    notes: { present: true, value: [note('n-1', 1, 60)] },
                    controlChanges: {
                        present: true,
                        value: [
                            { id: 'cc-press', controller: 64, value: 127, beat: 1, channel: 0 },
                            { id: 'cc-lift', controller: 64, value: 0, beat: 4 + 5e-10, channel: 0 },
                        ],
                    },
                    pitchBends: { present: false, value: [] },
                },
                sourceEntryBeat: 0,
                sourceEndBeat: 4,
                phaseHeadBeat: 0,
                passLengthBeats: 4,
                readEndBeat: 4 + 1.5e-9,
            };
            const source = readStartBeat === undefined ? baseSource : { ...baseSource, readStartBeat };
            const plan = prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-anchor-keep',
                        frozenSource: source,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                    },
                ],
            });
            expect(plan).not.toBeNull();
            const played = projectClipControllerEvents({
                controlChanges: plan!.next.clips[1]!.data.controlChanges.value,
                clip: { startBeat: 0, endBeat: 4, midiOffsetBeats: 0 },
                fromBeat: Number.NEGATIVE_INFINITY,
                toBeat: 4,
            });
            expect(played.filter((move) => move.closesClip)).toMatchObject([{ controller: 64, value: 0, beat: 4 }]);
        }

        // 1b. Fabricated-lift guard (both fast path and projectRowsAtSourceHead path):
        // lastVisibleEnd = 4, readEndBeat = 4 + 5e-10, cc-lift at 4 + 1.2e-9 (> lastVisibleEnd + tol).
        // Pre-flatten drops cc-lift; post-flatten must NOT keep or relocate it onto the closing line.
        for (const readStartBeat of [undefined, 0.5]) {
            const baseSource = {
                sourceClipId: `orig-anchor-drop-${readStartBeat ?? 'fast'}`,
                rows: {
                    notes: { present: true, value: [note('n-1', 1, 60)] },
                    controlChanges: {
                        present: true,
                        value: [
                            { id: 'cc-press', controller: 64, value: 127, beat: 1, channel: 0 },
                            { id: 'cc-lift', controller: 64, value: 0, beat: 4 + 1.2e-9, channel: 0 },
                        ],
                    },
                    pitchBends: { present: false, value: [] },
                },
                sourceEntryBeat: 0,
                sourceEndBeat: 4,
                phaseHeadBeat: 0,
                passLengthBeats: 4,
                readEndBeat: 4 + 5e-10,
            };
            const source = readStartBeat === undefined ? baseSource : { ...baseSource, readStartBeat };
            const plan = prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-anchor-drop',
                        frozenSource: source,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                    },
                ],
            });
            expect(plan).not.toBeNull();
            expect(plan!.next.clips[1]!.data.controlChanges.value).toMatchObject([
                { controller: 64, value: 127, beat: 1 },
            ]);
        }

        // 1c. Mid-loop conflict anchored on lastVisibleEnd = 2 vs readEndBeat = 2 + 1.5e-9:
        // cc-lift at 2 + 5e-10 is dropped on Repeat 0 pre-flatten yet closes Repeat 1 -> must refuse.
        const midLoopAnchorConflictSource = {
            sourceClipId: 'orig-midloop-anchor-conflict',
            rows: {
                notes: { present: true, value: [note('n-1', 1, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 1, channel: 0 },
                        { id: 'cc-lift', controller: 64, value: 0, beat: 2 + 5e-10, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readEndBeat: 2 + 1.5e-9,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-midloop-anchor-conflict',
                        frozenSource: midLoopAnchorConflictSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 6,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();

        // Conversely, readEndBeat = 2 + 5e-10 with cc-lift at 2 + 1.2e-9 (> lastVisibleEnd + tol) is
        // inaudible on both repeats pre-flatten -> flattens cleanly and drops cc-lift.
        const midLoopAnchorCleanSource = {
            ...midLoopAnchorConflictSource,
            sourceClipId: 'orig-midloop-anchor-clean',
            rows: {
                ...midLoopAnchorConflictSource.rows,
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 1, channel: 0 },
                        { id: 'cc-lift', controller: 64, value: 0, beat: 2 + 1.2e-9, channel: 0 },
                    ],
                },
            },
            readEndBeat: 2 + 5e-10,
        };
        const midLoopCleanPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-midloop-anchor-clean',
                    frozenSource: midLoopAnchorCleanSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 6,
                    loopEnabled: true,
                    loopLength: 4,
                },
            ],
        });
        expect(midLoopCleanPlan).not.toBeNull();
        expect(midLoopCleanPlan!.next.clips[1]!.data.controlChanges.value).toMatchObject([
            { controller: 64, value: 127, beat: 1 },
        ]);
    });

    it('folds near-onset expression pitchBend points in pre-flatten parity, checks fast-path RPN 0 bend range, kills +1 ULP tie and spanless sub-tolerance probes', () => {
        midiStore.set(EMPTY_STATE);

        // 1. Item 2: uncropped and cropped notes with expression.pitchBend within SAME_BEAT_TOLERANCE of onset
        // must not falsely refuse when a preceding channel bend sits earlier on the timeline.
        const nearOnsetBendSource = {
            sourceClipId: 'orig-near-onset',
            rows: {
                notes: {
                    present: true,
                    value: [
                        {
                            ...note('n-near-onset', 2, 60),
                            channel: 0,
                            expression: { pitchBend: [{ offsetBeats: 5e-10, value: 2000 }] },
                        },
                    ],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-earlier', value: 4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-near-onset',
                        frozenSource: nearOnsetBendSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                    },
                ],
            })
        ).not.toBeNull();

        // Cropped crossing note whose sliced expression.pitchBend lands at +5e-10 past headBeat = 2:
        const croppedNearOnsetSource = {
            sourceClipId: 'orig-cropped-near-onset',
            rows: {
                notes: {
                    present: true,
                    value: [
                        {
                            ...note('n-crop-near', 1, 60),
                            duration: 3,
                            channel: 0,
                            expression: { pitchBend: [{ offsetBeats: 1 + 5e-10, value: 2000 }] },
                        },
                    ],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-carry', value: 4096, beat: 1.5, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 2,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-cropped-near-onset',
                        frozenSource: croppedNearOnsetSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                    },
                ],
            })
        ).not.toBeNull();

        // 2. Item 3: fast path (no readStartBeat, no rpnBeforeHead) with readEndBeat = 4 dropping a
        // same-tolerance RPN 0 (12 semitones) at 4 - 8e-10 that governed a bend at 4 - 1.5e-9 -> must refuse.
        const fastPathRpnSource = {
            sourceClipId: 'orig-fast-rpn',
            rows: {
                notes: { present: true, value: [note('n-1', 1, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'rpn-msb', controller: 101, value: 0, beat: 4 - 8e-10, channel: 0 },
                        { id: 'rpn-lsb', controller: 100, value: 0, beat: 4 - 8e-10, channel: 0 },
                        { id: 'rpn-val', controller: 6, value: 12, beat: 4 - 8e-10, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-near-end', value: 4096, beat: 4 - 1.5e-9, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readEndBeat: 4,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-fast-rpn',
                        frozenSource: fastPathRpnSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                    },
                ],
            })
        ).toBeNull();
        // Positive control: RPN 0 matching the default 2 semitones preserves range parity and flattens cleanly.
        const fastPathSameRangeSource = {
            ...fastPathRpnSource,
            sourceClipId: 'orig-fast-rpn-default',
            rows: {
                ...fastPathRpnSource.rows,
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'rpn-msb', controller: 101, value: 0, beat: 4 - 8e-10, channel: 0 },
                        { id: 'rpn-lsb', controller: 100, value: 0, beat: 4 - 8e-10, channel: 0 },
                        { id: 'rpn-val', controller: 6, value: 2, beat: 4 - 8e-10, channel: 0 },
                    ],
                },
            },
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-fast-rpn-ok',
                        frozenSource: fastPathSameRangeSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                    },
                ],
            })
        ).not.toBeNull();

        // 3. Item 4a (+1 ULP higher-clipOrder bend tie): Copy 0 emits pb-0 at 6.666666666666666 (1 ULP before 20/3),
        // Copy 1 (frozen) emits pb-1 at 20/3 = 6.666666666666667 (+1 ULP after pb-0). Copy 1 (higher clipOrder)
        // must supersede Copy 0 within SAME_BEAT_TOLERANCE, exposing the recordedBeat inversion on Copy 2!
        const plusOneUlpFrozenSource = {
            sourceClipId: 'orig-plus-ulp-1',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-1', value: -4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 10,
            phaseHeadBeat: 0,
            passLengthBeats: 10,
            readStartBeat: 20 / 3,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [],
                'clip-2': [{ ...note('n-plus-ulp', 5, 60), duration: 4, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-0': [{ id: 'pb-0', value: 4096, beat: 4 + (3 - 1 / 3), channel: 0 }],
                'clip-1': [],
                'clip-2': [],
            },
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1', 'clip-2'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-ulp-0',
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 10,
                        midiOffsetBeats: 0,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-ulp-1',
                        frozenSource: plusOneUlpFrozenSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 10,
                    },
                    {
                        sourceClipId: 'clip-2',
                        targetClipId: 'frag-ulp-2',
                        fragmentStartBeat: 7,
                        fragmentEndBeat: 10,
                        midiOffsetBeats: 7,
                    },
                ],
            })
        ).toBeNull();

        // 4. Item 4b (spanless sub-tolerance frozen copy CC / pitchBend refusal):
        midiStore.set(EMPTY_STATE);
        const spanlessSubTolCcSource = {
            sourceClipId: 'orig-spanless-cc',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-before', controller: 64, value: 127, beat: 1, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 2,
            readEndBeat: 2 + 5e-10,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-spanless-cc',
                        frozenSource: spanlessSubTolCcSource,
                    },
                ],
            })
        ).toBeNull();

        const spanlessSubTolPbSource = {
            ...spanlessSubTolCcSource,
            sourceClipId: 'orig-spanless-pb',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-before', value: 2048, beat: 1, channel: 0 }],
                },
            },
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-spanless-pb',
                        frozenSource: spanlessSubTolPbSource,
                    },
                ],
            })
        ).toBeNull();

        const spanlessSubTolAfterOnlySource = {
            ...spanlessSubTolCcSource,
            sourceClipId: 'orig-spanless-after',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-after', controller: 64, value: 127, beat: 3, channel: 0 }],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-after', value: 2048, beat: 3, channel: 0 }],
                },
            },
        };
        const spanlessAfterPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-spanless-after',
                    frozenSource: spanlessSubTolAfterOnlySource,
                },
            ],
        });
        expect(spanlessAfterPlan).not.toBeNull();
        expect(spanlessAfterPlan!.next.clips[1]!.data.controlChanges.value).toEqual([]);
        expect(spanlessAfterPlan!.next.clips[1]!.data.pitchBends.value).toEqual([]);
    });

    it('guards dropped-repeat closing lifts, Pass-0 audible lifts under tolerance-capped readEndBeat, and same-clip dual-lane bend ties (E2c)', () => {
        midiStore.set(EMPTY_STATE);

        // 1. Sub-tolerance window where only the dropped trailing repeat [4, 4 + 5e-10) emits a closing pedal lift:
        // must refuse rather than silently dropping the closing sustain lift.
        const droppedRepeatClosingLiftSource = {
            sourceClipId: 'orig-dropped-closing-lift',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-lift-subtol', controller: 64, value: 0, beat: 5e-10, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readEndBeat: 5e-10,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-dropped-closing-lift',
                        frozenSource: droppedRepeatClosingLiftSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4 + 5e-10,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();

        // 2. Audible pedal lift when readEndBeat caps maxWindowEnd inside (lastRepeatEndInSource, lastRepeatEndInSource + tol]:
        // fragment [0, 14/3), loopLength 4, sourceEntryBeat 10/3, phaseHeadBeat 0 -> lastRepeatEndInSource = 4;
        // Repeat 1 grants closingLineBeat within SAME_BEAT_TOLERANCE, matching Repeat 0 and post-flatten ([press, lift]).
        const pass0AudibleLiftSource = {
            sourceClipId: 'orig-pass0-audible-lift',
            rows: {
                notes: { present: true, value: [note('n-1', 3.5, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 3.5, channel: 0 },
                        { id: 'cc-lift-pass0', controller: 64, value: 0, beat: 4 - 8e-10, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 10 / 3,
            sourceEndBeat: 22 / 3,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readEndBeat: 4 + 5e-10,
        };
        const pass0AudibleLiftPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-pass0-audible-lift',
                    frozenSource: pass0AudibleLiftSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 14 / 3,
                    loopEnabled: true,
                    loopLength: 4,
                },
            ],
        });
        expect(pass0AudibleLiftPlan).not.toBeNull();
        expect(pass0AudibleLiftPlan!.next.clips[1]!.data.controlChanges.value).toMatchObject([
            { controller: 64, value: 127, beat: 3.5 },
            { controller: 64, value: 0, beat: 4 - 8e-10 },
        ]);

        // Moving the lift to 4 - 2e-10 makes it inaudible on Repeat 0 (>= readEndBeat - 1e-9) while still closing
        // Repeat 1 within SAME_BEAT_TOLERANCE, which cannot flatten onto one un-read-bounded looped clip -> must refuse.
        const pass0InaudibleLiftSource = {
            ...pass0AudibleLiftSource,
            sourceClipId: 'orig-pass0-inaudible-lift',
            rows: {
                ...pass0AudibleLiftSource.rows,
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 3.5, channel: 0 },
                        { id: 'cc-lift-inaudible', controller: 64, value: 0, beat: 4 - 2e-10, channel: 0 },
                    ],
                },
            },
        };
        const pass0CleanPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-pass0-inaudible-lift',
                    frozenSource: pass0InaudibleLiftSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 14 / 3,
                    loopEnabled: true,
                    loopLength: 4,
                },
            ],
        });
        expect(pass0CleanPlan).toBeNull();

        // 3. Probe E2c: same-clip dual-lane carry onto readStartBeat = 4:
        // unscoped drawn bend at beat 1 (< ownBendBeat 2) + channelScoped wheel bend at beat 3 (> ownBendBeat 2)
        // both land on headBeat = 4 with identical clipOrder = 0. Later row must supersede earlier row (`>=`, not `>`),
        // so pre-flatten channel owns the bend (3 > 2) while post-flatten clipped note owns it (4 <= 4 + tol) -> must refuse!
        const sameClipDualLaneCarrySource = {
            sourceClipId: 'orig-same-clip-tie',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-cross', 2, 60), duration: 6, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [
                        { id: 'pb-drawn-1', value: -4096, beat: 1, channel: 0 },
                        { id: 'pb-wheel-3', value: 4096, beat: 3, channel: 0, channelScoped: true },
                    ],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readStartBeat: 4,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-same-clip-tie',
                        frozenSource: sameClipDualLaneCarrySource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).toBeNull();
    });

    it('strips sub-tolerance overshoot closing lifts on multi-repeat loops (9d) and projects triplet exact readStartBeat overhangs cleanly', () => {
        midiStore.set(EMPTY_STATE);

        // 1. Probe 9d: multi-repeat looped fragment [0, 8 + 5e-10) with dropped trailing overshoot repeat and
        // cc-lift at 4 - 5e-10 inside [maxWindowEnd - SAME_BEAT_TOLERANCE, maxWindowEnd) is inaudible on
        // Repeat 0 and has no pre-flatten closing line -> must flatten cleanly with cc-lift stripped.
        const probe9dSource = {
            sourceClipId: 'orig-probe-9d',
            rows: {
                notes: { present: true, value: [note('n-1', 1, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 1, channel: 0 },
                        { id: 'cc-lift-subtol', controller: 64, value: 0, beat: 4 - 5e-10, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
        };
        const probe9dPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-probe-9d',
                    frozenSource: probe9dSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 8 + 5e-10,
                    loopEnabled: true,
                    loopLength: 4,
                },
            ],
        });
        expect(probe9dPlan).not.toBeNull();
        expect(probe9dPlan!.next.clips[1]!.data.controlChanges.value).toMatchObject([
            { controller: 64, value: 127, beat: 1 },
        ]);

        // 2. Item 1 (strict hasReadStartOverhang on natural triplet grid):
        // sourceEntryBeat = 1/3, phaseHeadBeat = 2/3, fragmentStartBeat = 4 + 1/3 ->
        // fragmentStartInSource = 3.9999999999999996 < readStartBeat (4) by 1 ULP (< SAME_BEAT_TOLERANCE).
        // Pre-flatten masks cc-before (at 3.9999999999999996) behind cc-at-head (at 4); post-flatten must NOT
        // leak cc-before through the fast path.
        const tripletOverhangSource = {
            sourceClipId: 'orig-triplet-overhang',
            rows: {
                notes: { present: true, value: [note('n-1', 5, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-before', controller: 7, value: 60, beat: 4 + 1 / 3 - (2 / 3 - 1 / 3), channel: 0 },
                        { id: 'cc-at-head', controller: 7, value: 100, beat: 4, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 1 / 3,
            sourceEndBeat: 13 / 3,
            phaseHeadBeat: 2 / 3,
            passLengthBeats: 4,
            readStartBeat: 4,
        };
        const tripletOverhangPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-triplet-overhang',
                    frozenSource: tripletOverhangSource,
                    fragmentStartBeat: 4 + 1 / 3,
                    fragmentEndBeat: 8 + 1 / 3,
                },
            ],
        });
        expect(tripletOverhangPlan).not.toBeNull();
        const postTripletCcs = projectClipControllerEvents({
            controlChanges: tripletOverhangPlan!.next.clips[1]!.data.controlChanges.value,
            clip: {
                startBeat: 4 + 1 / 3,
                endBeat: 8 + 1 / 3,
                midiOffsetBeats: 4 + 1 / 3 - (2 / 3 - 1 / 3),
            },
            fromBeat: Number.NEGATIVE_INFINITY,
            toBeat: 8 + 1 / 3,
        });
        expect(postTripletCcs.map(({ controller, value }) => ({ controller, value }))).toEqual([
            { controller: 7, value: 100 },
        ]);
    });

    it('guards triplet +/- SAME_BEAT_TOLERANCE windows, spanless closing lifts, Probe 17 closing-line rewrites, and Probes 23/27 bend tolerances', () => {
        midiStore.set(EMPTY_STATE);

        // 1. Item 2a (line 499): single-repeat triplet where fragmentStartInSource + (end - start) rounds 1 ULP
        // below end - beatOffset (2.6666666666666665 < 2.666666666666667), so readStartBeat = 2.6666666666666665
        // gives headBeat === maxWindowEnd while projectFrozenMidiTakeWindow still emits carried CC 64 -> must refuse.
        const tripletLine499Source = {
            sourceClipId: 'orig-triplet-499',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-carry', controller: 64, value: 127, beat: 1, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 1 / 3,
            sourceEndBeat: 13 / 3,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 1 / 3 - (0 - 1 / 3) + (7 / 3 - 1 / 3),
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-triplet-499',
                        frozenSource: tripletLine499Source,
                        fragmentStartBeat: 1 / 3,
                        fragmentEndBeat: 7 / 3,
                    },
                ],
            })
        ).toBeNull();

        // 2. Item 2b (line 373): looped triplet [2/3, 5), loopLength 4, sourceEntryBeat 2/3, phaseHeadBeat 1 ->
        // lastRepeatEndInSource = 0.6666666666666663 < lastRepeat.endBeat - bo1 = 0.666666666666667.
        // With readStartBeat = lastRepeatEndInSource, headBeat === lastWindowEnd while Repeat 1 still emits carried CC -> must refuse.
        const tripletLine373ReadStart = 2 / 3 - (1 - 2 / 3) + (5 - (2 / 3 + 4));
        const tripletLine373Source = {
            sourceClipId: 'orig-triplet-373',
            rows: {
                notes: { present: true, value: [note('n-1', 1, 60)] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-carry-r1', controller: 64, value: 127, beat: 0.2, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 2 / 3,
            sourceEndBeat: 14 / 3,
            phaseHeadBeat: 1,
            passLengthBeats: 4,
            readStartBeat: tripletLine373ReadStart,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-triplet-373',
                        frozenSource: tripletLine373Source,
                        fragmentStartBeat: 2 / 3,
                        fragmentEndBeat: 5,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();

        // 3. Item 3 (spanless closing-line pedal lift within SAME_BEAT_TOLERANCE of readEnd):
        const spanlessClosingLiftSource = {
            sourceClipId: 'orig-spanless-closing-lift',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-lift-end', controller: 64, value: 0, beat: 2 + 8e-10, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 2,
            readEndBeat: 2 + 5e-10,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-spanless-closing-lift',
                        frozenSource: spanlessClosingLiftSource,
                    },
                ],
            })
        ).toBeNull();
        // Positive control: a non-lift CC at 2 + 8e-10 (>= readEnd) is inaudible -> allows with empty CCs.
        const spanlessNonLiftAfterSource = {
            ...spanlessClosingLiftSource,
            sourceClipId: 'orig-spanless-nonlift-after',
            rows: {
                ...spanlessClosingLiftSource.rows,
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-press-after', controller: 64, value: 127, beat: 2 + 8e-10, channel: 0 }],
                },
            },
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-spanless-nonlift-after',
                        frozenSource: spanlessNonLiftAfterSource,
                    },
                ],
            })
        ).not.toBeNull();

        // 4. Item 4 (Probe 17): projectRowsAtSourceHead must rewrite closingCcs onto closingLineBeat so a lift
        // at lastVisibleEnd - SAME_BEAT_TOLERANCE + Number.EPSILON survives a +1 ULP shift to post-flatten visibleEndBeat.
        const probe17LastVisibleEnd = 4 / 3 - (0.2 - 0.1);
        const probe17LiftBeat = probe17LastVisibleEnd - 1e-9 + Number.EPSILON;
        const probe17Source = {
            sourceClipId: 'orig-probe-17',
            rows: {
                notes: { present: true, value: [note('n-1', 0.6, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 0.6, channel: 0 },
                        { id: 'cc-lift', controller: 64, value: 0, beat: probe17LiftBeat, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0.1,
            sourceEndBeat: 4.1,
            phaseHeadBeat: 0.2,
            passLengthBeats: 4,
            readStartBeat: 0.5,
            readEndBeat: probe17LastVisibleEnd,
        };
        const probe17Plan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-probe-17',
                    frozenSource: probe17Source,
                    fragmentStartBeat: 1 / 3,
                    fragmentEndBeat: 4 / 3,
                },
            ],
        });
        expect(probe17Plan).not.toBeNull();
        const probe17Played = projectClipControllerEvents({
            controlChanges: probe17Plan!.next.clips[1]!.data.controlChanges.value,
            clip: {
                startBeat: 1 / 3,
                endBeat: 4 / 3,
                midiOffsetBeats: 1 / 3 - (0.2 - 0.1),
            },
            fromBeat: Number.NEGATIVE_INFINITY,
            toBeat: 4 / 3,
        });
        expect(probe17Played.filter((move) => move.closesClip)).toMatchObject([
            { controller: 64, value: 0, beat: 4 / 3 },
        ]);

        // 5. Item 5 (Probe 27) & Item 6 (Probe 23): Copy 0 frozen take collapses pb-0 (recorded at beat 1) onto
        // headBeat = 4 + 5e-10 (within (0, SAME_BEAT_TOLERANCE] after Copy 1's note onset at beat 4).
        const bendTolFrozenSource = {
            sourceClipId: 'orig-bend-tol',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-0', value: -4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readStartBeat: 4 + 5e-10,
        };

        // Probe 27: cropped note starting at 2 (ownBendBeat = 2, sounding at 4) flips from note-owned (1 <= 2)
        // to channel-owned (4 + 5e-10 > 2) because bend.beat = 4 + 5e-10 <= atBeat (4) + SAME_BEAT_TOLERANCE -> refuses.
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-probe-27', 2, 60), duration: 4, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-p27-0',
                        frozenSource: bendTolFrozenSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 8,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-p27-1',
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                        midiOffsetBeats: 4,
                    },
                ],
            })
        ).toBeNull();

        // Probe 23: uncropped note starting at 4 (ownBendBeat = 4) stays note-owned both pre-flatten (1 <= 4)
        // and post-flatten (4 + 5e-10 <= 4 + SAME_BEAT_TOLERANCE) -> lossless, must NOT refuse.
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-probe-23', 4, 60), duration: 2, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-p23-0',
                        frozenSource: bendTolFrozenSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 8,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-p23-1',
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                        midiOffsetBeats: 4,
                    },
                ],
            })
        ).not.toBeNull();
    });

    it('checks interior repeats on non-dyadic sub-tolerance loops and closes remaining tolerance and loopOriginBeat probes', () => {
        midiStore.set(EMPTY_STATE);

        // 1. Interior repeat on 3-repeat non-dyadic loop [0.1, 1.9), loopLength 0.6, readEndBeat = 0.1:
        // sourceWindowAt anchors Repeat 1 to sourceEntryBeat = 0.1 (no -1 ULP drift), so all three repeats are empty
        // and flatten losslessly with empty controls.
        const interiorRepeatSubTolSource = {
            sourceClipId: 'orig-interior-repeat',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-carry', controller: 64, value: 127, beat: 0, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0.1,
            sourceEndBeat: 0.7,
            phaseHeadBeat: 0.1,
            passLengthBeats: 0.6,
            readEndBeat: 0.1,
        };
        const interiorRepeatPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-interior-repeat',
                    frozenSource: interiorRepeatSubTolSource,
                    fragmentStartBeat: 0.1,
                    fragmentEndBeat: 1.9,
                    loopEnabled: true,
                    loopLength: 0.6,
                },
            ],
        });
        expect(interiorRepeatPlan).not.toBeNull();
        expect(interiorRepeatPlan!.next.clips[1]!.data.controlChanges.value).toEqual([]);

        // 2. Finding 1 (`row.beat >= readEndCutoff` in hasMidLoopClosingLiftConflict):
        // fragment [0, 6), loopLength 4, readEndBeat 3, sustain lift at beat 2 (< readEndCutoff = 3 - 1e-9)
        // plays on Repeat 0 both before and after flatten AND closes Repeat 1 -> lossless, must succeed.
        const midLoopAudibleLiftSource = {
            sourceClipId: 'orig-midloop-audible',
            rows: {
                notes: { present: true, value: [note('n-1', 1, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 1, channel: 0 },
                        { id: 'cc-lift-2', controller: 64, value: 0, beat: 2, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readEndBeat: 3,
        };
        const midLoopAudiblePlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-midloop-audible',
                    frozenSource: midLoopAudibleLiftSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 6,
                    loopEnabled: true,
                    loopLength: 4,
                },
            ],
        });
        expect(midLoopAudiblePlan).not.toBeNull();
        const midLoopPlayed = projectClipControllerEvents({
            controlChanges: midLoopAudiblePlan!.next.clips[1]!.data.controlChanges.value,
            clip: { startBeat: 0, endBeat: 6, midiOffsetBeats: 0, loopEnabled: true, loopLength: 4 },
            fromBeat: Number.NEGATIVE_INFINITY,
            toBeat: 6,
        });
        expect(
            midLoopPlayed.map(({ controller, value, beat, closesClip }) => ({ controller, value, beat, closesClip }))
        ).toEqual([
            { controller: 64, value: 127, beat: 1, closesClip: false },
            { controller: 64, value: 0, beat: 2, closesClip: false },
            { controller: 64, value: 127, beat: 5, closesClip: false },
            { controller: 64, value: 0, beat: 6, closesClip: true },
        ]);

        // 3. Finding 2 (`rpnBeforeHead` strict `row.beat < headBeat`):
        // RPN 0 (bend range = 12) sits AT headBeat = 2 alongside a pitch bend at beat 3 (same range 12) ->
        // must succeed without duplicating the 3 at-head RPN rows via syntheticRpns.
        const rpnAtHeadSource = {
            sourceClipId: 'orig-rpn-at-head',
            rows: {
                notes: { present: true, value: [note('n-1', 2.5, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'rpn-msb', controller: 101, value: 0, beat: 2, channel: 0 },
                        { id: 'rpn-lsb', controller: 100, value: 0, beat: 2, channel: 0 },
                        { id: 'rpn-val', controller: 6, value: 12, beat: 2, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-after', value: 4096, beat: 3, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readStartBeat: 2,
        };
        const rpnAtHeadPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-rpn-at-head',
                    frozenSource: rpnAtHeadSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 8,
                },
            ],
        });
        expect(rpnAtHeadPlan).not.toBeNull();
        expect(rpnAtHeadPlan!.next.clips[1]!.data.controlChanges.value).toHaveLength(3);

        // 4. Finding 3 (`+ SAME_BEAT_TOLERANCE` in `headBeat > maxWindowEnd + SAME_BEAT_TOLERANCE`):
        // fragment [0.1, 2.5), loopLength 0.6 -> maxWindowEnd = 0.7, Repeat 3 visibleEndBeat = 0.7000000000000002.
        // With readStartBeat = 0.7000000000000001 (> maxWindowEnd by 1 ULP, within SAME_BEAT_TOLERANCE),
        // Repeat 3 opens a non-empty window and emits carried CC 64 -> must refuse.
        const headAboveMaxWindowSource = {
            sourceClipId: 'orig-head-above-max',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-carry', controller: 64, value: 127, beat: 0, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0.1,
            sourceEndBeat: 0.7,
            phaseHeadBeat: 0.1,
            passLengthBeats: 0.6,
            readStartBeat: 0.7000000000000001,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-head-above-max',
                        frozenSource: headAboveMaxWindowSource,
                        fragmentStartBeat: 0.1,
                        fragmentEndBeat: 2.5,
                        loopEnabled: true,
                        loopLength: 0.6,
                    },
                ],
            })
        ).toBeNull();

        // 5. Finding 4 (positive side `headBeat > lastWindowEnd` of `Math.abs(headBeat - lastWindowEnd) <= tol`):
        // looped triplet [2/3, 5), loopLength 4 -> lastWindowEnd = 0.6666666666666663, Repeat 1 visibleEnd = 0.666666666666667.
        // With readStartBeat = 0.6666666666666666 (> lastWindowEnd), Repeat 1 still emits carried CC -> must refuse.
        const headAboveLastWindowSource = {
            sourceClipId: 'orig-head-above-last',
            rows: {
                notes: { present: true, value: [note('n-1', 1, 60)] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-carry-r1', controller: 64, value: 127, beat: 0.2, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 2 / 3,
            sourceEndBeat: 14 / 3,
            phaseHeadBeat: 1,
            passLengthBeats: 4,
            readStartBeat: 0.6666666666666666,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-head-above-last',
                        frozenSource: headAboveLastWindowSource,
                        fragmentStartBeat: 2 / 3,
                        fragmentEndBeat: 5,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();

        // 6. Finding 5 (empty spanless `headBeat >= readEnd` guard):
        // Spanless copy with sourceEntryBeat = 2 === readEndBeat = 2 (empty window) and earlier CC/bend at beat 1
        // must flatten cleanly with empty controls rather than falsely refusing.
        const emptySpanlessSource = {
            sourceClipId: 'orig-empty-spanless',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-1', controller: 64, value: 127, beat: 1, channel: 0 }],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-1', value: 2048, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 2,
            sourceEndBeat: 6,
            phaseHeadBeat: 2,
            passLengthBeats: 4,
            readEndBeat: 2,
        };
        const emptySpanlessPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-empty-spanless',
                    frozenSource: emptySpanlessSource,
                },
            ],
        });
        expect(emptySpanlessPlan).not.toBeNull();
        expect(emptySpanlessPlan!.next.clips[1]!.data.controlChanges.value).toEqual([]);
        expect(emptySpanlessPlan!.next.clips[1]!.data.pitchBends.value).toEqual([]);

        // 7. Finding 6 (`projectNonFrozenOwnBends` forwards `loopOriginBeat`):
        // Copy 0 (frozen [0, 8), readStartBeat 7.5) collapses pb-0 (beat 1) onto 7.5.
        // Copy 1 (non-frozen [6, 12), loopLength 4, loopOriginBeat 4, midiOffsetBeats 2) has its own bend at
        // source beat 0 (fires at timeline beat 8.0 on Pass 1, masking Copy 0's bend at 7.5 before the wrapped
        // tail of note `n-wrap` at 8.0 with ownBendBeat 7.0) -> lossless, must NOT falsely refuse.
        const maskedFrozenSource = {
            sourceClipId: 'orig-masked-by-origin',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-0', value: -4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readStartBeat: 7.5,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-wrap', 3, 60), duration: 2, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-0': [],
                'clip-1': [{ id: 'pb-own-0', value: 4096, beat: 0, channel: 0 }],
            },
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-origin-0',
                        frozenSource: maskedFrozenSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 8,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-origin-1',
                        fragmentStartBeat: 6,
                        fragmentEndBeat: 12,
                        midiOffsetBeats: 2,
                        loopEnabled: true,
                        loopLength: 4,
                        loopOriginBeat: 4,
                    },
                ],
            })
        ).not.toBeNull();
    });

    it('sorts out-of-order pre-head RPNs, checks external bends within +SAME_BEAT_TOLERANCE, and enforces spanless readEnd boundaries', () => {
        // 1. Unsorted pre-head RPN beat ordering (`.toSorted` in resolveHeadControlAndBendRows):
        // Beat 2 RPN 0 = +/-12 is listed BEFORE beat 1 RPN 0 = +/-2. Chronological order at headBeat = 3
        // must yield range +/-12 (not +/-2), matching the bend at beat 4 and succeeding with CC6 = 12.
        const unsortedRpnSource = {
            sourceClipId: 'orig-unsorted-rpn',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'rpn-b2-msb', controller: 101, value: 0, beat: 2, channel: 0 },
                        { id: 'rpn-b2-lsb', controller: 100, value: 0, beat: 2, channel: 0 },
                        { id: 'rpn-b2-data', controller: 6, value: 12, beat: 2, channel: 0 },
                        { id: 'rpn-b1-msb', controller: 101, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn-b1-lsb', controller: 100, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn-b1-data', controller: 6, value: 2, beat: 1, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-after-head', value: 2048, beat: 4, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 6,
            phaseHeadBeat: 0,
            passLengthBeats: 6,
            readStartBeat: 3,
        };
        midiStore.set({
            notesByClipId: { 'host-clip': [] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const unsortedRpnPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-unsorted-rpn',
                    frozenSource: unsortedRpnSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 6,
                },
            ],
        });
        expect(unsortedRpnPlan).not.toBeNull();
        const dataEntryAtHead = unsortedRpnPlan!.next.clips[1]!.data.controlChanges.value.find(
            (row) => row.controller === 6
        );
        expect(dataEntryAtHead?.value).toBe(12);
        expect(dataEntryAtHead?.beat).toBe(3);

        // 2. External bend within `(clipEndBeat, clipEndBeat + SAME_BEAT_TOLERANCE]` on a 3-pass looped non-frozen clip:
        // Copy 0 (frozen [0, 12), readStartBeat = 8 + 5e-10) collapses its beat-2 bend onto 8 + 5e-10.
        // Copy 1 (non-frozen [0, 8 + 2e-10), loopLength 4) wraps a note tail onto Pass 2 at startBeat = 8 (ownBendBeat = 7).
        // Copy 0's bend sits past clipEndBeat = 8 + 2e-10 but within +SAME_BEAT_TOLERANCE, flipping Pass 2's bend owner.
        const tolBoundaryFrozenSource = {
            sourceClipId: 'orig-ext-bend-tol',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-tol-0', value: -4096, beat: 2, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 12,
            phaseHeadBeat: 0,
            passLengthBeats: 12,
            readStartBeat: 8 + 5e-10,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-pass2-wrap', 3, 60), duration: 2, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-tol-0',
                        frozenSource: tolBoundaryFrozenSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 12,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-tol-1',
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 8 + 2e-10,
                        midiOffsetBeats: 0,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();

        // 3. Spanless sub-tolerance pedal-lift proximity guard (`Math.abs(row.beat - readEnd) <= SAME_BEAT_TOLERANCE`):
        // A sustain lift at beat 3 (strictly past readEndBeat + SAME_BEAT_TOLERANCE) is outside the sub-tolerance
        // window [2, 2 + 5e-10) and must not falsely trigger refusal.
        const lateLiftSpanlessSource = {
            sourceClipId: 'orig-spanless-late-lift',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-late-lift', controller: 64, value: 0, beat: 3, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 2,
            readEndBeat: 2 + 5e-10,
        };
        midiStore.set({
            notesByClipId: { 'host-clip': [] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const lateLiftPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-spanless-late-lift',
                    frozenSource: lateLiftSpanlessSource,
                },
            ],
        });
        expect(lateLiftPlan).not.toBeNull();
        expect(lateLiftPlan!.next.clips[1]!.data.controlChanges.value).toEqual([]);

        // 4. Spanless exact `beat === readEnd` strict `< readEnd` boundaries for non-lift CC and pitch bend:
        // Neither a non-lift CC nor a pitch bend at exact `beat === readEndBeat` emits on the half-open window.
        const exactReadEndSpanlessSource = {
            sourceClipId: 'orig-spanless-at-end',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-at-read-end', controller: 64, value: 127, beat: 2 + 5e-10, channel: 0 }],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-at-read-end', value: 2048, beat: 2 + 5e-10, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 2,
            readEndBeat: 2 + 5e-10,
        };
        const exactReadEndPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-spanless-at-end',
                    frozenSource: exactReadEndSpanlessSource,
                },
            ],
        });
        expect(exactReadEndPlan).not.toBeNull();
        expect(exactReadEndPlan!.next.clips[1]!.data.controlChanges.value).toEqual([]);
        expect(exactReadEndPlan!.next.clips[1]!.data.pitchBends.value).toEqual([]);
    });

    it('preserves zero-duration readStart notes, allows notes at exact loopEnd, guards spanless readStart>=readEnd, exact-tolerance windows, postBends-only pass expansion, and non-dyadic bend offset parity', () => {
        // 1. `clipNoteToReadBounds` (`note.startBeat >= readStart && note.startBeat < readEnd`):
        // A zero-duration note starting at exact `startBeat === readStart` must be preserved.
        const zeroDurationAtHeadSource = {
            sourceClipId: 'orig-zero-dur-head',
            rows: {
                notes: {
                    present: true,
                    value: [{ id: 'n-zero-at-read-start', pitch: 60, startBeat: 4, duration: 0, velocity: 100 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readStartBeat: 4,
            readEndBeat: 7,
        };
        midiStore.set({
            notesByClipId: { 'host-clip': [] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const zeroDurPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-zero-dur-head',
                    frozenSource: zeroDurationAtHeadSource,
                    fragmentStartBeat: 4,
                    fragmentEndBeat: 7,
                },
            ],
        });
        expect(zeroDurPlan).not.toBeNull();
        expect(zeroDurPlan!.next.clips[1]!.data.notes.value).toHaveLength(1);
        expect(zeroDurPlan!.next.clips[1]!.data.notes.value[0]!.startBeat).toBe(4);
        expect(zeroDurPlan!.next.clips[1]!.data.notes.value[0]!.duration).toBe(0);

        // 2. `hasDroppedWrappedTail` (`capped.startBeat < loopEndSourceBeat`):
        // A note starting at exact `startBeat === loopEndSourceBeat` on a bounded looped take is outside
        // the first loop iteration rather than a wrapped tail and must not trigger refusal.
        const exactLoopEndNoteSource = {
            sourceClipId: 'orig-exact-loop-end-note',
            rows: {
                notes: {
                    present: true,
                    value: [note('n-at-loop-end', 4, 60)],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readStartBeat: 0,
            readEndBeat: 6,
        };
        const exactLoopEndPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-exact-loop-end-note',
                    frozenSource: exactLoopEndNoteSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 8,
                    loopEnabled: true,
                    loopLength: 4,
                },
            ],
        });
        expect(exactLoopEndPlan).not.toBeNull();

        // 3. `hasSubToleranceEmittedControls` (`Math.max(fragmentStartInSource, readStartBeat ?? -Infinity) >= readEnd`):
        // A spanless source with `sourceEntryBeat < readEndBeat` and `readStartBeat >= readEndBeat` has an empty
        // window and must materialize cleanly with empty controls despite an earlier CC/bend before `readEndBeat`.
        const emptyReadStartSpanlessResult = materializeFrozenMidiTakeRows({
            source: {
                sourceClipId: 'orig-spanless-readstart-ge-end',
                rows: {
                    notes: { present: false, value: [] },
                    controlChanges: {
                        present: true,
                        value: [{ id: 'cc-before-end', controller: 64, value: 127, beat: 1, channel: 0 }],
                    },
                    pitchBends: {
                        present: true,
                        value: [{ id: 'pb-before-end', value: 2048, beat: 1, channel: 0 }],
                    },
                },
                sourceEntryBeat: 0,
                sourceEndBeat: 4,
                phaseHeadBeat: 0,
                passLengthBeats: 4,
                readStartBeat: 2,
                readEndBeat: 2,
            },
        });
        expect(emptyReadStartSpanlessResult).not.toBeNull();
        expect(emptyReadStartSpanlessResult!.controlChanges).toEqual([]);
        expect(emptyReadStartSpanlessResult!.pitchBends).toEqual([]);

        // 4. `materializeFrozenControlAndBendRows` (`headBeat >= maxWindowEnd - SAME_BEAT_TOLERANCE`):
        // An exact `SAME_BEAT_TOLERANCE`-wide spanless window (`[4 - 1e-9, 4)`) carrying an earlier CC
        // must hit the sub-tolerance refusal branch rather than silently flattening to empty controls.
        const exactToleranceWindowSource = {
            sourceClipId: 'orig-exact-tol-window',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-exact-tol', controller: 64, value: 127, beat: 1, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 4 - 1e-9,
            readEndBeat: 4,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-exact-tol-window',
                        frozenSource: exactToleranceWindowSource,
                    },
                ],
            })
        ).toBeNull();

        // 5. `findLatestOverlappingExternalBendBeat` (`for (const bend of [...preBends, ...postBends])`):
        // Copy 0 (frozen [0.2, 1.7), loopLength 0.3, sourceEntryBeat 0, phaseHeadBeat 0.1, bend at 0.3999999989999999)
        // emits preBends on repeats 0..3 (stopping at ~1.4, before Copy 1's startBeat = 1.45), while its non-dyadic
        // repeat 4 emits a postBend at ~1.7. Copy 1 (non-frozen [1.45, 2.0), loopLength 0.1) flips bend ownership
        // only on Pass 3 (`startBeat = 1.75`, `ownBendBeat = 1.67`), so scanning `postBends` is required to extend
        // checked passes past Pass 1 (`1.65`) onto Pass 3 (`1.75`).
        const postBendsLaterFrozenSource = {
            sourceClipId: 'orig-post-bends-later',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-r4-post-only', value: -4096, beat: 0.3999999989999999, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 1,
            phaseHeadBeat: 0.1,
            passLengthBeats: 1,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-short-loop', 0.02, 60), duration: 0.1, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-post-later-0',
                        frozenSource: postBendsLaterFrozenSource,
                        fragmentStartBeat: 0.2,
                        fragmentEndBeat: 1.7,
                        loopEnabled: true,
                        loopLength: 0.3,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-post-later-1',
                        fragmentStartBeat: 1.45,
                        fragmentEndBeat: 2,
                        midiOffsetBeats: 0,
                        loopEnabled: true,
                        loopLength: 0.1,
                    },
                ],
            })
        ).toBeNull();

        // 6. `projectCopyPitchBends` (`frozenMidiTakeSourceBeat(copy.frozenSource, copy.fragmentStartBeat)`):
        // With `sourceEntryBeat: 0.1, phaseHeadBeat: 0.2, fragmentStartBeat: 4 / 3, fragmentEndBeat: 4 / 3 + 0.5`,
        // `beat = 1.733333332333333` equals both pre-flatten and post-flatten `visibleEndBeat - SAME_BEAT_TOLERANCE`,
        // so Copy 0 emits no bend in either pass. Reversing subtraction order shifts `midiOffsetBeats` by +1 ULP,
        // causing Copy 0 to emit a phantom post-flatten bend that flips Copy 1's crossing note at `startBeat: 1.9`.
        const nonDyadicOffsetFrozenSource = {
            sourceClipId: 'orig-non-dyadic-offset',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-ulp-cutoff', value: -4096, beat: 1.733333332333333, channel: 0 }],
                },
            },
            sourceEntryBeat: 0.1,
            sourceEndBeat: 4,
            phaseHeadBeat: 0.2,
            passLengthBeats: 4,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-cross-ulp', 1.5, 60), duration: 2, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-ulp-0',
                        frozenSource: nonDyadicOffsetFrozenSource,
                        fragmentStartBeat: 4 / 3,
                        fragmentEndBeat: 4 / 3 + 0.5,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-ulp-1',
                        fragmentStartBeat: 1.9,
                        fragmentEndBeat: 4,
                        midiOffsetBeats: 1.9,
                    },
                ],
            })
        ).not.toBeNull();
    });

    it('drops boundary-touching positive-duration notes without zero-duration phantoms', () => {
        // `clipNoteToReadBounds` (`if (clippedEnd <= clippedStart)`):
        // Positive-duration notes touching readStartBeat (end === readStart) or readEndBeat (start === readEnd)
        // must be dropped rather than emitted as phantom zero-duration notes.
        const touchingReadBoundsSource = {
            sourceClipId: 'orig-touching-read-bounds',
            rows: {
                notes: {
                    present: true,
                    value: [
                        { id: 'n-touch-start', pitch: 60, startBeat: 2, duration: 2, velocity: 100 },
                        { id: 'n-touch-end', pitch: 64, startBeat: 7, duration: 1, velocity: 100 },
                    ],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readStartBeat: 4,
            readEndBeat: 7,
        };
        midiStore.set({
            notesByClipId: { 'host-clip': [] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const touchingPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-touching-read-bounds',
                    frozenSource: touchingReadBoundsSource,
                    fragmentStartBeat: 4,
                    fragmentEndBeat: 7,
                },
            ],
        });
        expect(touchingPlan).not.toBeNull();
        expect(touchingPlan!.next.clips[1]!.data.notes.value).toEqual([]);
    });

    it('preserves channelScoped isolation and clipOrder tie-breaking across all pre- and post-flatten bend projections', () => {
        // 1. `collectPreFlattenAllRepeatBends` (`channelScoped: bend.channelScoped === true`):
        // Copy 0 (frozen [0, 8), readStartBeat 4) carries a channelScoped ch-1 bend at beat 3 (collapses to 4).
        // Copy 1 (non-frozen [4, 8), midiOffsetBeats 4) has a ch-0 crossing note (`ownBendBeat = 2 < 3`).
        // Channel-1 scoped bend must not reach ch-0 in pre-flatten bends -> lossless flatten succeeds.
        const preScopedFrozenSource = {
            sourceClipId: 'orig-pre-scoped-ch1',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-ch1-scoped', value: -4096, beat: 3, channel: 1, channelScoped: true }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readStartBeat: 4,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-ch0-cross', 2, 60), duration: 4, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-pre-scoped-0',
                        frozenSource: preScopedFrozenSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 8,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-pre-scoped-1',
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                        midiOffsetBeats: 4,
                    },
                ],
            })
        ).not.toBeNull();

        // 2. `projectCopyPitchBends` (`channelScoped: bend.channelScoped === true`):
        // Copy 0 (non-frozen [0, 4)) carries a channelScoped ch-1 bend at beat 3.
        // Copy 1 (frozen [0, 8), readStartBeat 4) clips a ch-0 note (`startBeat: 2 -> 4`), advancing its
        // ownBendBeat from 2 to 4 across beat 3. Because Copy 0's bend is scoped to ch-1, ch-0 is unaffected.
        const downstreamFrozenCh0Source = {
            sourceClipId: 'orig-downstream-ch0',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-f-ch0', 2, 60), duration: 4, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readStartBeat: 4,
        };
        midiStore.set({
            notesByClipId: { 'clip-0': [], 'clip-1': [] },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-0': [{ id: 'pb-nf-ch1', value: -4096, beat: 3, channel: 1, channelScoped: true }],
                'clip-1': [],
            },
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-proj-scoped-0',
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                        midiOffsetBeats: 0,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-proj-scoped-1',
                        frozenSource: downstreamFrozenCh0Source,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).not.toBeNull();

        // 3. `collectPostFlattenRepeats` (`channelScoped: bend.channelScoped === true`):
        // Single frozen copy [4, 8) without readStartBeat carries a crossing ch-0 note (`ownBendBeat = 2`)
        // alongside a channelScoped ch-1 bend at beat 3 (`recordedBeat = 3 > 2`). Post-flatten repeats
        // must keep `channelScoped: true` so the ch-1 bend never captures the ch-0 note.
        const selfScopedFrozenSource = {
            sourceClipId: 'orig-self-scoped-ch1',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-ch0-own', 2, 60), duration: 4, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-self-ch1', value: -4096, beat: 3, channel: 1, channelScoped: true }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
        };
        midiStore.set({
            notesByClipId: { 'host-clip': [] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-self-scoped',
                        frozenSource: selfScopedFrozenSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).not.toBeNull();

        // 4. `projectNonFrozenOwnBends` (`channelScoped: bend.channelScoped === true`):
        // Copy 0 (frozen [0, 8), readStartBeat 4) collapses a ch-0 bend from beat 1 onto beat 4.
        // Copy 1 (non-frozen [5, 8), midiOffsetBeats 5) holds an affected ch-0 crossing note (`ownBendBeat = 2`)
        // AND a later channelScoped ch-1 own bend at beat 4.5 (carried onto 5). The ch-1 bend must not mask
        // Copy 0's ch-0 inversion, so flatten must refuse (`null`).
        const collapsingCh0Source = {
            sourceClipId: 'orig-ch0-collapse',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-ch0-collapse', value: -4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readStartBeat: 4,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-ch0-affected', 2, 60), duration: 5, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-0': [],
                'clip-1': [{ id: 'pb-own-ch1-scoped', value: 4096, beat: 4.5, channel: 1, channelScoped: true }],
            },
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-nf-own-scoped-0',
                        frozenSource: collapsingCh0Source,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 8,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-nf-own-scoped-1',
                        fragmentStartBeat: 5,
                        fragmentEndBeat: 8,
                        midiOffsetBeats: 5,
                    },
                ],
            })
        ).toBeNull();

        // 5. `collectPreFlattenRepeats` & `collectPostFlattenRepeats` (`clipOrder: input.clipOrder`):
        // Copy 0 occupies index 0. Copy 1 (non-frozen [0, 8), index 1) emits a bend at beat 4 (`recordedBeat = 4`).
        // Copy 2 (frozen [4, 8), index 2) carries its own bend onto beat 4 (`recordedBeat = 1`) and a crossing note
        // (`ownBendBeat = 2`). Index 2 beats index 1 on both pre and post repeats -> lossless flatten succeeds;
        // mutating either pre or post `clipOrder` to 0 lets Copy 1 beat Copy 2 on one side only and falsely refuses.
        const copy2FrozenTieSource = {
            sourceClipId: 'orig-copy2-tie',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-copy2', 2, 60), duration: 4, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-copy2', value: 4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
        };
        midiStore.set({
            notesByClipId: { 'clip-0': [], 'clip-1': [], 'clip-2': [] },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-0': [],
                'clip-1': [{ id: 'pb-copy1', value: -4096, beat: 4, channel: 0 }],
                'clip-2': [],
            },
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1', 'clip-2'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-tie-pad-0',
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 1,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-tie-ext-1',
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 8,
                        midiOffsetBeats: 0,
                    },
                    {
                        sourceClipId: 'clip-2',
                        targetClipId: 'frag-tie-frozen-2',
                        frozenSource: copy2FrozenTieSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).not.toBeNull();

        // 6. `projectNonFrozenOwnBends` (`clipOrder: input.clipOrder`):
        // Copy 0 occupies index 0. Copy 1 (frozen [0, 8), index 1, readStartBeat 4) collapses a bend from beat 1
        // onto beat 4. Copy 2 (non-frozen [4, 8), index 2, midiOffsetBeats 4) carries its own bend onto beat 4
        // (`recordedBeat = 3`) over a crossing note (`ownBendBeat = 2`). Index 2 beats index 1 in both pre and post
        // so Copy 1's collapse is masked -> lossless flatten succeeds; mutating `:367` to 0 lets Copy 1 win and refuses.
        const copy1CollapseSource = {
            sourceClipId: 'orig-copy1-collapse',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-f-copy1', value: -4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readStartBeat: 4,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [],
                'clip-2': [{ ...note('n-nf-copy2', 2, 60), duration: 4, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-0': [],
                'clip-1': [],
                'clip-2': [{ id: 'pb-own-copy2', value: 4096, beat: 3, channel: 0 }],
            },
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1', 'clip-2'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-nf-order-0',
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 1,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-nf-order-1',
                        frozenSource: copy1CollapseSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 8,
                    },
                    {
                        sourceClipId: 'clip-2',
                        targetClipId: 'frag-nf-order-2',
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                        midiOffsetBeats: 4,
                    },
                ],
            })
        ).not.toBeNull();
    });

    it('tracks max overlapping external bend across pre/post, checks post-only external bends on frozen consumers, and refuses exact loopEnd-tol readStart wraps', () => {
        // 1. `findLatestOverlappingExternalBendBeat` (`&& (latest === undefined || bend.beat > latest)`):
        // Copy 0 (frozen [0.3, 1.8), loopLength 0.3, sourceEntryBeat 0.1, phaseHeadBeat 0.2) carries an early bend
        // at 0.205 (so postBends is non-empty and ends at 1.505 < 1.55) AND a bend at 0.5 - 1e-9 (emitted in preBends
        // up to ~1.8 on repeats 3 and 4). Copy 1 (non-frozen [1.55, 2.1), loopLength 0.1) flips ownership only on
        // Pass 3 (`startBeat = 1.85`, `ownBendBeat = 1.77`); keeping max beat instead of overwriting with postBends'
        // earlier 1.505 is required to expand checked passes onto Pass 3 and refuse (`null`).
        const preLaterThanPostFrozenSource = {
            sourceClipId: 'orig-pre-later-than-post',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [
                        { id: 'pb-early-both', value: 1024, beat: 0.205, channel: 0 },
                        { id: 'pb-late-pre-only', value: -4096, beat: 0.5 - 1e-9, channel: 0 },
                    ],
                },
            },
            sourceEntryBeat: 0.1,
            sourceEndBeat: 1,
            phaseHeadBeat: 0.2,
            passLengthBeats: 1,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-pass3-pre', 0.02, 60), duration: 0.1, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-pre-max-0',
                        frozenSource: preLaterThanPostFrozenSource,
                        fragmentStartBeat: 0.3,
                        fragmentEndBeat: 1.8,
                        loopEnabled: true,
                        loopLength: 0.3,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-pre-max-1',
                        fragmentStartBeat: 1.55,
                        fragmentEndBeat: 2.1,
                        midiOffsetBeats: 0,
                        loopEnabled: true,
                        loopLength: 0.1,
                    },
                ],
            })
        ).toBeNull();

        // 2. `hasAnyFrozenBendInput` (`|| input.postPrecedingPitchBends.length > 0`):
        // Copy 0 (frozen [1/3, 4/3), sourceEntryBeat 0.1, phaseHeadBeat 0.2, bend at 1.233333332333333) emits
        // `preBends = []` and `postBends = [beat ~1.3333]`. Downstream frozen Copy 1 ([1.5, 4)) carries NO own
        // pitch bends and a crossing note with `expression.pitchBend` (`ownBendBeat = 1.0 < 1.3333`), so
        // `postPrecedingPitchBends.length > 0` is the sole trigger that enters inversion detection and refuses.
        const postOnlyProducerSource = {
            sourceClipId: 'orig-post-only-producer',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-post-only-emit', value: -4096, beat: 1.233333332333333, channel: 0 }],
                },
            },
            sourceEntryBeat: 0.1,
            sourceEndBeat: 4,
            phaseHeadBeat: 0.2,
            passLengthBeats: 4,
        };
        const bendlessFrozenConsumerSource = {
            sourceClipId: 'orig-bendless-frozen-consumer',
            rows: {
                notes: {
                    present: true,
                    value: [
                        {
                            id: 'n-frozen-expr-cross',
                            pitch: 60,
                            startBeat: 1,
                            duration: 2,
                            velocity: 100,
                            channel: 0,
                            expression: { pitchBend: [{ offsetBeats: 0.25, value: 2000 }] },
                        },
                    ],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
        };
        midiStore.set({
            notesByClipId: { 'clip-0': [], 'clip-1': [] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-post-only-0',
                        frozenSource: postOnlyProducerSource,
                        fragmentStartBeat: 1 / 3,
                        fragmentEndBeat: 4 / 3,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-post-only-1',
                        frozenSource: bendlessFrozenConsumerSource,
                        fragmentStartBeat: 1.5,
                        fragmentEndBeat: 4,
                    },
                ],
            })
        ).toBeNull();

        // 3. `hasDroppedWrappedTail` (`clipped.startBeat >= loopEndSourceBeat - SAME_BEAT_TOLERANCE`):
        // Exact `readStartBeat = loopEndSourceBeat - 1e-9` clips note [3, 5) to `clipped.startBeat = 4 - 1e-9`,
        // which must still refuse (`null`) on the `>=` boundary rather than passing under strict `>`.
        const exactTolWrapSource = {
            sourceClipId: 'orig-exact-tol-wrap',
            rows: {
                notes: {
                    present: true,
                    value: [{ id: 'n-exact-tol-wrap', pitch: 60, startBeat: 3, duration: 2, velocity: 100 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readStartBeat: 4 - 1e-9,
        };
        midiStore.set({
            notesByClipId: { 'host-clip': [] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-exact-tol-wrap',
                        frozenSource: exactTolWrapSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 8,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();
    });

    it('ranks same-beat clipOrder in timeline order when copies are passed reversed and enforces exact/ULP lastWindowEnd tail tolerance', () => {
        // 1. Reversed-order same-beat tie-breaking (`materializeAllCopies` assigns clipOrder from sorted timeline rank):
        // Same two overlapping clips as `preserves clipOrder tie-breaking on same-beat overlapping bends`,
        // passed in reversed caller order (`[2, 4)` before `[0, 4)`). Timeline rank must still place `[2, 4)`
        // after `[0, 4)` so `[2, 4)` outranks `[0, 4)` at beat 2 and detects the bend-owner inversion (`null`).
        midiStore.set({
            notesByClipId: {
                'clip-0': [{ ...note('n-tie-rev', 2.5, 60), duration: 1, pitchBend: 500, channel: 0 }],
                'clip-1': [],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-0': [{ id: 'pb-0-tie-rev', value: -2048, beat: 0.2, channel: 0 }],
            },
        });
        const reversedTieFrozenSource = {
            sourceClipId: 'orig-tie-rev',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'rpn-rev-msb', controller: 101, value: 0, beat: 0.5, channel: 0 },
                        { id: 'rpn-rev-lsb', controller: 100, value: 0, beat: 0.5, channel: 0 },
                        { id: 'rpn-rev-data', controller: 6, value: 12, beat: 0.5, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-1-tie-rev', value: 4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-tie-rev-1',
                        frozenSource: reversedTieFrozenSource,
                        fragmentStartBeat: 2,
                        fragmentEndBeat: 4,
                    },
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-tie-rev-0',
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                        midiOffsetBeats: 1,
                        loopEnabled: true,
                        loopLength: 2,
                    },
                ],
            })
        ).toBeNull();

        // 2. `hasPartialOrDroppedSubToleranceControls` (`headBeat >= lastWindowEnd - SAME_BEAT_TOLERANCE`):
        // (a) Exact boundary: `headBeat = 1e-9 === lastWindowEnd - 1e-9` (`lastWindowEnd = 2e-9`) with carried CC at 0 -> null.
        const exactLastBoundarySource = {
            sourceClipId: 'orig-exact-last-boundary',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-last-exact', controller: 64, value: 127, beat: 0, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: -4,
            passLengthBeats: 4,
            readStartBeat: 1e-9,
        };
        midiStore.set({
            notesByClipId: { 'host-clip': [] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-exact-last-boundary',
                        frozenSource: exactLastBoundarySource,
                        fragmentStartBeat: -4,
                        fragmentEndBeat: 2e-9,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();

        // (b) Positive-beat ULP witness: `fragment = [0, 6 + 1e-9)`, `loopLength = 4`, `readStartBeat = 2`
        // gives `lastWindowEnd = 2.000000001000000082740371`, so `Math.abs(headBeat - lastWindowEnd) > 1e-9`
        // by 1 ULP while `headBeat >= lastWindowEnd - SAME_BEAT_TOLERANCE` is true (matching `projectMidiClipWindow`).
        const positiveUlpTailSource = {
            sourceClipId: 'orig-positive-ulp-tail',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-ulp-tail', controller: 64, value: 127, beat: 0, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 2,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-positive-ulp-tail',
                        frozenSource: positiveUlpTailSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 6 + 1e-9,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();

        // (c) Positive control just above tolerance (`[0, 6 + 1e-6)`): flattens cleanly without false refusal.
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-above-tol-tail',
                        frozenSource: positiveUlpTailSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 6 + 1e-6,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).not.toBeNull();
    });

    it('detects Pass-1 bend-owner inversion from a 1-ULP timeline-beat reorder across three copies', () => {
        // Every copy preserves strict emitted-bend parity (zero dropped or fabricated bends):
        // Copy 0 (clipOrder 0, non-frozen [0, 2)): emits bend at exact beat 0.9500000000000001.
        // Copy 2 (clipOrder 2, frozen [0.9, 2), sourceEntryBeat 0, phaseHeadBeat 0.2, readStartBeat 0.75, bend at 0.7):
        //   emits the carried bend at preBeat = 0.75 + 0.2 = 0.95 and postBeat = 0.9 + (0.75 - 0.7) = 0.9500000000000001 (+1 ULP).
        // Copy 1 (clipOrder 1, non-frozen [0.449999999, 2), loopLength 0.5, midiOffsetBeats 0.5):
        //   otherBends.pre  sorts as [Copy 2 (0.95, clipOrder 2), Copy 0 (0.9500000000000001, clipOrder 0)].
        //   otherBends.post sorts as [Copy 0 (0.9500000000000001, clipOrder 0), Copy 2 (0.9500000000000001, clipOrder 2)].
        //   On Pass 1 (startBeat = 0.949999999, +tol = 0.95), wrapped note tail has ownBendBeat ~0.75:
        //   pre has Copy 2 in force (channel wins), post has neither (0.9500000000000001 > 0.95 -> note wins).
        const ulpShiftCopy2Source = {
            sourceClipId: 'orig-cliporder-ulp-shift',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-ulp-c2', value: -4096, beat: 0.7, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0.2,
            passLengthBeats: 4,
            readStartBeat: 0.75,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-mid-cliporder', 0.8, 60), duration: 0.5, pitchBend: 2000, channel: 0 }],
                'clip-2': [],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-0': [{ id: 'pb-c0-tie', value: -4096, beat: 0.9 + (0.75 - 0.7), channel: 0 }],
                'clip-1': [],
                'clip-2': [],
            },
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1', 'clip-2'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-co-0',
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 2,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-co-1',
                        fragmentStartBeat: 0.449999999,
                        fragmentEndBeat: 2,
                        midiOffsetBeats: 0.5,
                        loopEnabled: true,
                        loopLength: 0.5,
                    },
                    {
                        sourceClipId: 'clip-2',
                        targetClipId: 'frag-co-2',
                        frozenSource: ulpShiftCopy2Source,
                        fragmentStartBeat: 0.9,
                        fragmentEndBeat: 2,
                    },
                ],
            })
        ).toBeNull();
    });

    it('refuses 1-ULP non-dyadic visibleEndBeat drops, fabrications, and inner-to-closing flips on frozen CCs, closing lifts, and channel bends', () => {
        const dropSpan = {
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0.4,
            passLengthBeats: 4,
            fragmentStartBeat: 0.1,
            fragmentEndBeat: 4 / 3,
        };
        const fabricateSpan = {
            sourceEntryBeat: 0.1,
            sourceEndBeat: 4,
            phaseHeadBeat: 0.2,
            passLengthBeats: 4,
            fragmentStartBeat: 1 / 3,
            fragmentEndBeat: 4 / 3,
        };
        const plainHeldNote = {
            id: 'n-plain-held',
            pitch: 60,
            startBeat: 0.5,
            duration: 1,
            velocity: 100,
            channel: 0,
        };

        // 1a. Dropped channel pitch bend on [0.1, 4/3) with plain held and downstream notes -> null.
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ id: 'n-plain-down', pitch: 64, startBeat: 1.5, duration: 0.5, velocity: 100, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-drop-pb-0',
                        frozenSource: {
                            sourceClipId: 'orig-drop-pb',
                            rows: {
                                notes: { present: true, value: [plainHeldNote] },
                                controlChanges: { present: false, value: [] },
                                pitchBends: {
                                    present: true,
                                    value: [{ id: 'pb-drop', value: -4096, beat: 0.9333333323333332, channel: 0 }],
                                },
                            },
                            sourceEntryBeat: dropSpan.sourceEntryBeat,
                            sourceEndBeat: dropSpan.sourceEndBeat,
                            phaseHeadBeat: dropSpan.phaseHeadBeat,
                            passLengthBeats: dropSpan.passLengthBeats,
                        },
                        fragmentStartBeat: dropSpan.fragmentStartBeat,
                        fragmentEndBeat: dropSpan.fragmentEndBeat,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-drop-pb-1',
                        fragmentStartBeat: 4 / 3,
                        fragmentEndBeat: 3,
                        midiOffsetBeats: 4 / 3,
                    },
                ],
            })
        ).toBeNull();

        // 1b. Fabricated channel pitch bend on [1/3, 4/3) with plain held and downstream notes -> null.
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-fab-pb-0',
                        frozenSource: {
                            sourceClipId: 'orig-fab-pb',
                            rows: {
                                notes: { present: true, value: [plainHeldNote] },
                                controlChanges: { present: false, value: [] },
                                pitchBends: {
                                    present: true,
                                    value: [{ id: 'pb-fab', value: -4096, beat: 1.233333332333333, channel: 0 }],
                                },
                            },
                            sourceEntryBeat: fabricateSpan.sourceEntryBeat,
                            sourceEndBeat: fabricateSpan.sourceEndBeat,
                            phaseHeadBeat: fabricateSpan.phaseHeadBeat,
                            passLengthBeats: fabricateSpan.passLengthBeats,
                        },
                        fragmentStartBeat: fabricateSpan.fragmentStartBeat,
                        fragmentEndBeat: fabricateSpan.fragmentEndBeat,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-fab-pb-1',
                        fragmentStartBeat: 4 / 3,
                        fragmentEndBeat: 3,
                        midiOffsetBeats: 4 / 3,
                    },
                ],
            })
        ).toBeNull();

        // 1c. Bend-only (zero-note) dropped and fabricated pitch bends still refuse via emitted-bend parity.
        midiStore.set({ notesByClipId: { 'host-clip': [] }, ccByClipId: {}, pitchBendByClipId: {} });
        for (const [id, span, beat] of [
            ['drop-pb-noteless', dropSpan, 0.9333333323333332],
            ['fab-pb-noteless', fabricateSpan, 1.233333332333333],
        ] as const) {
            expect(
                prepareMidiClipFanOutState({
                    sourceClipIds: ['host-clip'],
                    copies: [
                        {
                            sourceClipId: 'host-clip',
                            targetClipId: `frag-${id}`,
                            frozenSource: {
                                sourceClipId: `orig-${id}`,
                                rows: {
                                    notes: { present: false, value: [] },
                                    controlChanges: { present: false, value: [] },
                                    pitchBends: {
                                        present: true,
                                        value: [{ id: `pb-${id}`, value: -4096, beat, channel: 0 }],
                                    },
                                },
                                sourceEntryBeat: span.sourceEntryBeat,
                                sourceEndBeat: span.sourceEndBeat,
                                phaseHeadBeat: span.phaseHeadBeat,
                                passLengthBeats: span.passLengthBeats,
                            },
                            fragmentStartBeat: span.fragmentStartBeat,
                            fragmentEndBeat: span.fragmentEndBeat,
                        },
                    ],
                }),
                id
            ).toBeNull();
        }

        // 2a-2e. Control-change and closing-lift 1-ULP drops, fabrications, and inner-to-closing flips -> null.
        const ccCases = [
            {
                id: 'drop-inner-cc',
                span: dropSpan,
                cc: { id: 'cc-drop-inner', controller: 64, value: 127, beat: 0.9333333323333332, channel: 0 },
            },
            {
                id: 'drop-closing-lift',
                span: dropSpan,
                cc: { id: 'cc-drop-lift', controller: 64, value: 0, beat: 0.9333333343333332, channel: 0 },
            },
            {
                id: 'fab-inner-cc',
                span: fabricateSpan,
                cc: { id: 'cc-fab-inner', controller: 64, value: 127, beat: 1.233333332333333, channel: 0 },
            },
            {
                id: 'fab-closing-lift',
                span: fabricateSpan,
                cc: { id: 'cc-fab-lift', controller: 64, value: 0, beat: 1.2333333343333333, channel: 0 },
            },
            {
                id: 'inner-to-closing-flip',
                span: dropSpan,
                cc: { id: 'cc-flip-lift', controller: 64, value: 0, beat: 0.9333333323333332, channel: 0 },
            },
        ];
        midiStore.set({ notesByClipId: { 'host-clip': [] }, ccByClipId: {}, pitchBendByClipId: {} });
        for (const testCase of ccCases) {
            expect(
                prepareMidiClipFanOutState({
                    sourceClipIds: ['host-clip'],
                    copies: [
                        {
                            sourceClipId: 'host-clip',
                            targetClipId: `frag-${testCase.id}`,
                            frozenSource: {
                                sourceClipId: `orig-${testCase.id}`,
                                rows: {
                                    notes: { present: false, value: [] },
                                    controlChanges: { present: true, value: [testCase.cc] },
                                    pitchBends: { present: false, value: [] },
                                },
                                sourceEntryBeat: testCase.span.sourceEntryBeat,
                                sourceEndBeat: testCase.span.sourceEndBeat,
                                phaseHeadBeat: testCase.span.phaseHeadBeat,
                                passLengthBeats: testCase.span.passLengthBeats,
                            },
                            fragmentStartBeat: testCase.span.fragmentStartBeat,
                            fragmentEndBeat: testCase.span.fragmentEndBeat,
                        },
                    ],
                }),
                testCase.id
            ).toBeNull();
        }
    });

    it('detects Repeat-1 carry-swap channel and channelScoped differences and plain-note 1-ULP bend boundary flips', () => {
        // 1. `precedingBendsDiffer` (`left.channel !== right.channel ||`):
        // Copy 0 emits the exact same two bends on Repeat 1 in swapped order (`[pb-a ch0, pb-b ch1]` pre vs
        // `[pb-b ch1, pb-a ch0]` post) with matching beats and recordedBeats within SAME_BEAT_TOLERANCE;
        // Copy 1's ch1 note at 0.4999999989999999 flips ownership on pb-b's 1-ULP recordedBeat shift.
        const makeRepeat1SwapSource = (sourceClipId: string, pbBChannel: number, pbBScoped: boolean) => ({
            sourceClipId,
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [
                        { id: 'pb-a', value: 4096, beat: 0.2, channel: 0, channelScoped: true },
                        {
                            id: 'pb-b',
                            value: -4096,
                            beat: 0.19999999999999996,
                            channel: pbBChannel,
                            channelScoped: pbBScoped,
                        },
                    ],
                },
            },
            sourceEntryBeat: 0.1,
            sourceEndBeat: 0.4,
            phaseHeadBeat: 0.1,
            passLengthBeats: 1,
        });
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [
                    {
                        id: 'n-r1-swap',
                        pitch: 60,
                        startBeat: 0.4999999989999999,
                        duration: 0.2,
                        velocity: 100,
                        pitchBend: 2000,
                        channel: 1,
                    },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-r1-ch-0',
                        frozenSource: makeRepeat1SwapSource('orig-r1-ch', 1, true),
                        fragmentStartBeat: 0.2,
                        fragmentEndBeat: 0.75,
                        loopEnabled: true,
                        loopLength: 0.3,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-r1-ch-1',
                        fragmentStartBeat: 0.5,
                        fragmentEndBeat: 1,
                        midiOffsetBeats: 0.5,
                    },
                ],
            })
        ).toBeNull();

        // 2. `precedingBendsDiffer` (`left.channelScoped !== right.channelScoped ||`):
        // Sibling Repeat-1 carry-swap with both bends on channel 0 (`pb-a` scoped, `pb-b` unscoped).
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-r1-scoped-0',
                        frozenSource: makeRepeat1SwapSource('orig-r1-scoped', 0, false),
                        fragmentStartBeat: 0.2,
                        fragmentEndBeat: 0.75,
                        loopEnabled: true,
                        loopLength: 0.3,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-r1-scoped-1',
                        fragmentStartBeat: 0.5,
                        fragmentEndBeat: 1,
                        midiOffsetBeats: 0.5,
                    },
                ],
            })
        ).toBeNull();

        // 3. Plain note (`ownBendBeat === undefined`) in `repeatHasBendOwnerMismatch` (frozen consumer)
        // and `segmentsFlipBendOwner` (non-frozen consumer) under 1-ULP timeline shift (zero dropped/fabricated bends):
        const ulpShiftProducer = {
            sourceClipId: 'orig-plain-ulp-producer',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-plain-ulp', value: -4096, beat: 0.7, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0.2,
            passLengthBeats: 4,
            readStartBeat: 0.75,
        };
        const plainFrozenConsumer = {
            sourceClipId: 'orig-plain-frozen-consumer',
            rows: {
                notes: {
                    present: true,
                    value: [
                        {
                            id: 'n-plain-frozen',
                            pitch: 60,
                            startBeat: 0.949999999,
                            duration: 0.5,
                            velocity: 100,
                            channel: 0,
                        },
                    ],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [
                    {
                        id: 'n-plain-nonfrozen',
                        pitch: 60,
                        startBeat: 0.949999999,
                        duration: 0.5,
                        velocity: 100,
                        channel: 0,
                    },
                ],
                'clip-2': [],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-0': [{ id: 'pb-plain-c0', value: -4096, beat: 0.9 + (0.75 - 0.7), channel: 0 }],
                'clip-1': [],
                'clip-2': [],
            },
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-plain-f0',
                        frozenSource: ulpShiftProducer,
                        fragmentStartBeat: 0.9,
                        fragmentEndBeat: 2,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-plain-f1',
                        frozenSource: plainFrozenConsumer,
                        fragmentStartBeat: 0.5,
                        fragmentEndBeat: 2,
                    },
                ],
            })
        ).toBeNull();
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1', 'clip-2'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-plain-nf0',
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 2,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-plain-nf1',
                        fragmentStartBeat: 0.5,
                        fragmentEndBeat: 2,
                        midiOffsetBeats: 0.5,
                    },
                    {
                        sourceClipId: 'clip-2',
                        targetClipId: 'frag-plain-nf2',
                        frozenSource: ulpShiftProducer,
                        fragmentStartBeat: 0.9,
                        fragmentEndBeat: 2,
                    },
                ],
            })
        ).toBeNull();
        // 4. 2-clip (no decoy clip) non-frozen plain-note 1-ULP boundary flip -> null,
        // plus positive control when the note is safely outside the 1-ULP boundary -> non-null.
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-1', 'clip-2'],
                copies: [
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-plain-2clip-nf1',
                        fragmentStartBeat: 0.5,
                        fragmentEndBeat: 2,
                        midiOffsetBeats: 0.5,
                    },
                    {
                        sourceClipId: 'clip-2',
                        targetClipId: 'frag-plain-2clip-nf2',
                        frozenSource: ulpShiftProducer,
                        fragmentStartBeat: 0.9,
                        fragmentEndBeat: 2,
                    },
                ],
            })
        ).toBeNull();
        midiStore.set({
            notesByClipId: {
                'clip-1': [
                    {
                        id: 'n-plain-safe',
                        pitch: 60,
                        startBeat: 1.5,
                        duration: 0.4,
                        velocity: 100,
                        channel: 0,
                    },
                ],
                'clip-2': [],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-1', 'clip-2'],
                copies: [
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-plain-2clip-safe1',
                        fragmentStartBeat: 0.5,
                        fragmentEndBeat: 2,
                        midiOffsetBeats: 0.5,
                    },
                    {
                        sourceClipId: 'clip-2',
                        targetClipId: 'frag-plain-2clip-safe2',
                        frozenSource: ulpShiftProducer,
                        fragmentStartBeat: 0.9,
                        fragmentEndBeat: 2,
                    },
                ],
            })
        ).not.toBeNull();
    });
    it('enforces every field and length contract in verifyFrozenControllerAndBendParity and hasFrozenMidiBendOwnerInversion', () => {
        const baseRepeats = [
            {
                absoluteOccurrenceIndex: 0,
                startBeat: 0,
                endBeat: 4,
                passHeadBeat: 0,
                strideBeats: 4,
                loops: false,
                endsFragment: true,
            },
        ];
        const baseCc = { id: 'cc-1', controller: 64, value: 127, beat: 1, channel: 0 };
        const baseCcCh1 = { id: 'cc-1-ch1', controller: 64, value: 127, beat: 1, channel: 1 };
        const baseBend = { id: 'pb-1', value: 4096, beat: 1, channel: 0, channelScoped: false };
        const baseBendScoped = { id: 'pb-1-scoped', value: 4096, beat: 1, channel: 0, channelScoped: true };
        const baseSource = {
            sourceClipId: 'orig-direct-parity',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [
                        baseCc,
                        baseCcCh1,
                        { id: 'cc-mod', controller: 1, value: 64, beat: 1, channel: 0 },
                        { id: 'rpn-msb', controller: 101, value: 0, beat: 2, channel: 0 },
                        { id: 'rpn-lsb', controller: 100, value: 0, beat: 2, channel: 0 },
                        { id: 'rpn-data', controller: 6, value: 12, beat: 2, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [
                        baseBend,
                        baseBendScoped,
                        { id: 'pb-2', value: -2048, beat: 1, channel: 1, channelScoped: true },
                    ],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
        };
        const baseParityInput = {
            source: baseSource,
            fragmentStartBeat: 0,
            fragmentEndBeat: 4,
            clipOrder: 0,
            fragmentStartInSource: 0,
            repeats: baseRepeats,
            materializedNotes: [] as ReturnType<typeof note>[],
            materializedControlChanges: baseSource.rows.controlChanges.value,
            materializedPitchBends: baseSource.rows.pitchBends.value,
        };

        // Positive control: independent CC lanes/channels and distinct pitch-bend channels/scoping commute at the same beat.
        expect(
            verifyFrozenControllerAndBendParity({
                ...baseParityInput,
                materializedControlChanges: [
                    baseCcCh1,
                    { id: 'cc-mod', controller: 1, value: 64, beat: 1, channel: 0 },
                    baseCc,
                    { id: 'rpn-msb', controller: 101, value: 0, beat: 2, channel: 0 },
                    { id: 'rpn-lsb', controller: 100, value: 0, beat: 2, channel: 0 },
                    { id: 'rpn-data', controller: 6, value: 12, beat: 2, channel: 0 },
                ],
                materializedPitchBends: [
                    { id: 'pb-2', value: -2048, beat: 1, channel: 1, channelScoped: true },
                    baseBendScoped,
                    baseBend,
                ],
            })
        ).not.toBeNull();

        // Invalid fragment span (`!pre`) returns null.
        expect(
            verifyFrozenControllerAndBendParity({
                ...baseParityInput,
                fragmentStartBeat: 4,
                fragmentEndBeat: 4,
            })
        ).toBeNull();

        // Each controller field mismatch (channel, controller/RPN order, value, beat > tol) returns null.
        const replaceFirstCc = (override: Partial<typeof baseCc>) => [
            { ...baseCc, ...override },
            ...baseSource.rows.controlChanges.value.slice(1),
        ];
        expect(
            verifyFrozenControllerAndBendParity({
                ...baseParityInput,
                materializedControlChanges: replaceFirstCc({ channel: 1 }),
            })
        ).toBeNull();
        expect(
            verifyFrozenControllerAndBendParity({
                ...baseParityInput,
                materializedControlChanges: replaceFirstCc({ controller: 7 }),
            })
        ).toBeNull();
        expect(
            verifyFrozenControllerAndBendParity({
                ...baseParityInput,
                materializedControlChanges: [
                    baseCc,
                    baseCcCh1,
                    { id: 'cc-mod', controller: 1, value: 64, beat: 1, channel: 0 },
                    { id: 'rpn-lsb', controller: 100, value: 0, beat: 2, channel: 0 },
                    { id: 'rpn-msb', controller: 101, value: 0, beat: 2, channel: 0 },
                    { id: 'rpn-data', controller: 6, value: 12, beat: 2, channel: 0 },
                ],
            })
        ).toBeNull();
        expect(
            verifyFrozenControllerAndBendParity({
                ...baseParityInput,
                materializedControlChanges: replaceFirstCc({ value: 64 }),
            })
        ).toBeNull();
        expect(
            verifyFrozenControllerAndBendParity({
                ...baseParityInput,
                materializedControlChanges: replaceFirstCc({ beat: 1.01 }),
            })
        ).toBeNull();

        // Each pitch-bend field mismatch (channel, channelScoped, value, beat > tol) returns null on a single-bend source.
        const singleBendSource = {
            ...baseSource,
            rows: {
                ...baseSource.rows,
                controlChanges: { present: false, value: [] },
                pitchBends: { present: true, value: [baseBend] },
            },
        };
        const singleBendInput = {
            ...baseParityInput,
            source: singleBendSource,
            materializedControlChanges: [],
        };
        expect(
            verifyFrozenControllerAndBendParity({
                ...singleBendInput,
                materializedPitchBends: [{ ...baseBend, channel: 2 }],
            })
        ).toBeNull();
        expect(
            verifyFrozenControllerAndBendParity({
                ...singleBendInput,
                materializedPitchBends: [{ ...baseBend, channelScoped: true }],
            })
        ).toBeNull();
        expect(
            verifyFrozenControllerAndBendParity({
                ...singleBendInput,
                materializedPitchBends: [{ ...baseBend, value: 2048 }],
            })
        ).toBeNull();
        expect(
            verifyFrozenControllerAndBendParity({
                ...singleBendInput,
                materializedPitchBends: [{ ...baseBend, beat: 1.01 }],
            })
        ).toBeNull();

        // Same-beat, same-(channel, channelScoped) pitch bends with distinct values are order-sensitive (last-write-wins).
        const sameLaneOrderSource = {
            ...baseSource,
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [
                        { id: 'pb-first', value: 4096, beat: 1, channel: 0, channelScoped: false },
                        { id: 'pb-second', value: -4096, beat: 1, channel: 0, channelScoped: false },
                    ],
                },
            },
        };
        expect(
            verifyFrozenControllerAndBendParity({
                ...baseParityInput,
                source: sameLaneOrderSource,
                materializedControlChanges: [],
                materializedPitchBends: [
                    { id: 'pb-second', value: -4096, beat: 1, channel: 0, channelScoped: false },
                    { id: 'pb-first', value: 4096, beat: 1, channel: 0, channelScoped: false },
                ],
            })
        ).toBeNull();

        // Empty-source materialized-length guards (empty-all positive control + fabricated note/CC/bend refusals).
        const emptyParitySource = {
            ...baseSource,
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
        };
        const emptyParityInput = {
            ...baseParityInput,
            source: emptyParitySource,
            materializedNotes: [],
            materializedControlChanges: [],
            materializedPitchBends: [],
        };
        expect(verifyFrozenControllerAndBendParity(emptyParityInput)).toEqual([]);
        expect(
            verifyFrozenControllerAndBendParity({
                ...emptyParityInput,
                materializedNotes: [note('n-fab-empty', 1, 60)],
            })
        ).toBeNull();
        expect(
            verifyFrozenControllerAndBendParity({
                ...emptyParityInput,
                materializedControlChanges: [baseCc],
            })
        ).toBeNull();
        expect(
            verifyFrozenControllerAndBendParity({
                ...emptyParityInput,
                materializedPitchBends: [baseBend],
            })
        ).toBeNull();

        // Note-segment parity unit checks: commuting same-beat chord order + wrapped same-id segments pass,
        // while isolated id, startBeat (> tol), and duration (> tol) mismatches return null.
        const nWrap = { id: 'n-wrap', pitch: 60, startBeat: 1.5, duration: 1, velocity: 100 };
        const nInner = { id: 'n-inner', pitch: 64, startBeat: 0.5, duration: 0.5, velocity: 100 };
        const nChord = { id: 'n-chord', pitch: 67, startBeat: 0.5, duration: 0.5, velocity: 100 };
        const loopedNoteRepeats = [
            {
                absoluteOccurrenceIndex: 0,
                startBeat: 0,
                endBeat: 2,
                passHeadBeat: 0,
                strideBeats: 2,
                loops: true,
                endsFragment: true,
            },
        ];
        const noteParitySource = {
            ...emptyParitySource,
            sourceEndBeat: 2,
            passLengthBeats: 2,
            rows: {
                notes: { present: true, value: [nWrap, nInner, nChord] },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
        };
        const noteParityInput = {
            ...emptyParityInput,
            source: noteParitySource,
            fragmentEndBeat: 2,
            loopEnabled: true,
            loopLength: 2,
            repeats: loopedNoteRepeats,
        };
        expect(
            verifyFrozenControllerAndBendParity({
                ...noteParityInput,
                materializedNotes: [nChord, nInner, nWrap],
            })
        ).not.toBeNull();
        const singleNoteSource = {
            ...emptyParitySource,
            rows: {
                notes: { present: true, value: [nInner] },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
        };
        const singleNoteInput = {
            ...emptyParityInput,
            source: singleNoteSource,
        };
        expect(
            verifyFrozenControllerAndBendParity({
                ...singleNoteInput,
                materializedNotes: [{ ...nInner, id: 'n-other' }],
            })
        ).toBeNull();
        expect(
            verifyFrozenControllerAndBendParity({
                ...singleNoteInput,
                materializedNotes: [{ ...nInner, startBeat: 0.6 }],
            })
        ).toBeNull();
        expect(
            verifyFrozenControllerAndBendParity({
                ...singleNoteInput,
                materializedNotes: [{ ...nInner, duration: 0.6 }],
            })
        ).toBeNull();

        // Direct `hasFrozenMidiBendOwnerInversion` checks for defense-in-depth guards:
        // (a) `precedingBendsDiffer` length mismatch + `findLatestOverlappingExternalBendBeat` `...postBends`:
        const bend0 = { beat: 0.1, recordedBeat: 0.1, channel: 0, channelScoped: false, clipOrder: 0 };
        const bend28 = { beat: 2.8, recordedBeat: 2.8, channel: 0, channelScoped: false, clipOrder: 0 };
        expect(
            hasFrozenMidiBendOwnerInversion({
                kind: 'clip',
                clipOrder: 1,
                clipId: 'direct-clip-post-flip',
                startBeat: 0,
                endBeat: 4,
                midiOffsetBeats: 0,
                loopEnabled: true,
                loopLength: 1,
                notes: [{ id: 'n-loop', pitch: 60, startBeat: 0.6, duration: 0.2, velocity: 100, channel: 0 }],
                pitchBends: [],
                prePrecedingPitchBends: [],
                postPrecedingPitchBends: [bend28],
            })
        ).toBe(true);
        // Same-prefix longer `postPrecedingPitchBends` with wrapped note flipping on Pass 3 (`startBeat = 3.0`, `ownBendBeat = 2.6 < 2.8`):
        expect(
            hasFrozenMidiBendOwnerInversion({
                kind: 'clip',
                clipOrder: 1,
                clipId: 'direct-clip-prefix',
                startBeat: 0,
                endBeat: 4,
                midiOffsetBeats: 0,
                loopEnabled: true,
                loopLength: 1,
                notes: [
                    {
                        id: 'n-loop-pb',
                        pitch: 60,
                        startBeat: 0.6,
                        duration: 0.6,
                        velocity: 100,
                        pitchBend: 2000,
                        channel: 0,
                    },
                ],
                pitchBends: [],
                prePrecedingPitchBends: [bend0],
                postPrecedingPitchBends: [bend0, bend28],
            })
        ).toBe(true);
        // (b) `findLatestOverlappingExternalBendBeat` (`&& (latest === undefined || bend.beat > latest)`):
        expect(
            hasFrozenMidiBendOwnerInversion({
                kind: 'clip',
                clipOrder: 1,
                clipId: 'direct-clip-max',
                startBeat: 0,
                endBeat: 4,
                midiOffsetBeats: 0,
                loopEnabled: true,
                loopLength: 1,
                notes: [
                    {
                        id: 'n-loop-max',
                        pitch: 60,
                        startBeat: 0.6,
                        duration: 0.6,
                        velocity: 100,
                        pitchBend: 2000,
                        channel: 0,
                    },
                ],
                pitchBends: [],
                prePrecedingPitchBends: [bend28],
                postPrecedingPitchBends: [bend0],
            })
        ).toBe(true);
        // (c) `hasAnyFrozenBendInput` (`|| input.postPrecedingPitchBends.length > 0`) with plain note:
        const plainSource = {
            sourceClipId: 'orig-direct-frozen-plain',
            rows: {
                notes: {
                    present: true,
                    value: [{ id: 'n-f-plain', pitch: 60, startBeat: 3, duration: 0.5, velocity: 100, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
        };
        expect(
            hasFrozenMidiBendOwnerInversion({
                kind: 'frozen',
                clipOrder: 1,
                source: plainSource,
                fragment: { startBeat: 0, endBeat: 4 },
                fragmentStartInSource: 0,
                repeats: baseRepeats,
                nextNotes: plainSource.rows.notes.value,
                nextPitchBends: [],
                prePrecedingPitchBends: [],
                postPrecedingPitchBends: [bend28],
            })
        ).toBe(true);
        // `repeatHasBendOwnerMismatch` (`origSegments.length !== nextSegments.length`):
        // strictly more sounding segments in `nextNotes` matching the `origSegments` prefix must return `true`.
        expect(
            hasFrozenMidiBendOwnerInversion({
                kind: 'frozen',
                clipOrder: 1,
                source: plainSource,
                fragment: { startBeat: 0, endBeat: 4 },
                fragmentStartInSource: 0,
                repeats: baseRepeats,
                nextNotes: [
                    ...plainSource.rows.notes.value,
                    { id: 'n-f-zextra', pitch: 64, startBeat: 3.5, duration: 0.25, velocity: 100, channel: 0 },
                ],
                nextPitchBends: [],
                prePrecedingPitchBends: [bend0],
                postPrecedingPitchBends: [bend0],
            })
        ).toBe(true);

        // (d) Isolated single-field witnesses for every clause in `precedingBendsDiffer`:
        // channel, channelScoped, clipOrder, exact beat, and exact recordedBeat.
        expect(
            hasFrozenMidiBendOwnerInversion({
                kind: 'clip',
                clipOrder: 1,
                clipId: 'direct-pbd-channel',
                startBeat: 0,
                endBeat: 2,
                midiOffsetBeats: 0,
                loopEnabled: false,
                notes: [{ id: 'n-ch1', pitch: 60, startBeat: 1.5, duration: 0.2, velocity: 100, channel: 1 }],
                pitchBends: [],
                prePrecedingPitchBends: [{ beat: 1, recordedBeat: 1, channel: 0, channelScoped: true, clipOrder: 0 }],
                postPrecedingPitchBends: [{ beat: 1, recordedBeat: 1, channel: 1, channelScoped: true, clipOrder: 0 }],
            })
        ).toBe(true);
        expect(
            hasFrozenMidiBendOwnerInversion({
                kind: 'clip',
                clipOrder: 1,
                clipId: 'direct-pbd-scoped',
                startBeat: 0,
                endBeat: 2,
                midiOffsetBeats: 0,
                loopEnabled: false,
                notes: [{ id: 'n-ch1', pitch: 60, startBeat: 1.5, duration: 0.2, velocity: 100, channel: 1 }],
                pitchBends: [],
                prePrecedingPitchBends: [{ beat: 1, recordedBeat: 1, channel: 0, channelScoped: true, clipOrder: 0 }],
                postPrecedingPitchBends: [{ beat: 1, recordedBeat: 1, channel: 0, channelScoped: false, clipOrder: 0 }],
            })
        ).toBe(true);
        expect(
            hasFrozenMidiBendOwnerInversion({
                kind: 'clip',
                clipOrder: 1,
                clipId: 'direct-pbd-cliporder',
                startBeat: 1,
                endBeat: 2,
                midiOffsetBeats: 1,
                loopEnabled: false,
                notes: [
                    {
                        id: 'n-cross',
                        pitch: 60,
                        startBeat: 0.5,
                        duration: 1,
                        velocity: 100,
                        pitchBend: 2000,
                        channel: 0,
                    },
                ],
                pitchBends: [{ id: 'pb-own-carry', value: 1024, beat: 0, channel: 0 }],
                prePrecedingPitchBends: [{ beat: 1, recordedBeat: 1, channel: 0, channelScoped: false, clipOrder: 0 }],
                postPrecedingPitchBends: [{ beat: 1, recordedBeat: 1, channel: 0, channelScoped: false, clipOrder: 2 }],
            })
        ).toBe(true);
        // Matching-clipOrder positive control alongside `direct-pbd-cliporder`.
        expect(
            hasFrozenMidiBendOwnerInversion({
                kind: 'clip',
                clipOrder: 1,
                clipId: 'direct-pbd-cliporder-same',
                startBeat: 1,
                endBeat: 2,
                midiOffsetBeats: 1,
                loopEnabled: false,
                notes: [
                    {
                        id: 'n-cross',
                        pitch: 60,
                        startBeat: 0.5,
                        duration: 1,
                        velocity: 100,
                        pitchBend: 2000,
                        channel: 0,
                    },
                ],
                pitchBends: [{ id: 'pb-own-carry', value: 1024, beat: 0, channel: 0 }],
                prePrecedingPitchBends: [{ beat: 1, recordedBeat: 1, channel: 0, channelScoped: false, clipOrder: 0 }],
                postPrecedingPitchBends: [{ beat: 1, recordedBeat: 1, channel: 0, channelScoped: false, clipOrder: 0 }],
            })
        ).toBe(false);
        expect(
            hasFrozenMidiBendOwnerInversion({
                kind: 'clip',
                clipOrder: 1,
                clipId: 'direct-pbd-beat',
                startBeat: 0.5,
                endBeat: 2,
                midiOffsetBeats: 0.5,
                loopEnabled: false,
                notes: [
                    {
                        id: 'n-ulp-beat',
                        pitch: 60,
                        startBeat: 0.9999999989999999,
                        duration: 0.2,
                        velocity: 100,
                        channel: 0,
                    },
                ],
                pitchBends: [],
                prePrecedingPitchBends: [
                    { beat: 0.9999999999999999, recordedBeat: 1, channel: 0, channelScoped: false, clipOrder: 0 },
                ],
                postPrecedingPitchBends: [{ beat: 1, recordedBeat: 1, channel: 0, channelScoped: false, clipOrder: 0 }],
            })
        ).toBe(true);
        expect(
            hasFrozenMidiBendOwnerInversion({
                kind: 'clip',
                clipOrder: 1,
                clipId: 'direct-pbd-recorded',
                startBeat: 1,
                endBeat: 2,
                midiOffsetBeats: 1,
                loopEnabled: false,
                notes: [
                    {
                        id: 'n-cross-rec',
                        pitch: 60,
                        startBeat: 0.5,
                        duration: 1,
                        velocity: 100,
                        pitchBend: 2000,
                        channel: 0,
                    },
                ],
                pitchBends: [],
                prePrecedingPitchBends: [
                    { beat: 1, recordedBeat: 0.2, channel: 0, channelScoped: false, clipOrder: 0 },
                ],
                postPrecedingPitchBends: [{ beat: 1, recordedBeat: 1, channel: 0, channelScoped: false, clipOrder: 0 }],
            })
        ).toBe(true);
    });

    it('refuses non-dyadic 1-ULP looped note fabrication/drop across all repeats, accepts unsorted source CCs, and deep-clones nested note expressions', () => {
        // 1a. Finding 1 Input A (0-bend, 1-repeat triplet loop-end):
        // Both pre-flatten (sub-noise sliver filter) and post-flatten (isBeatInClipLoopWindow ceiling) emit [] -> lossless flatten.
        midiStore.set({ notesByClipId: { 'clip-src': [] }, ccByClipId: {}, pitchBendByClipId: {} });
        const tripletLoopEndSource = {
            sourceClipId: 'clip-src',
            sourceEntryBeat: 1 / 3,
            sourceEndBeat: 1,
            phaseHeadBeat: 2 / 3,
            passLengthBeats: 1,
            rows: {
                notes: {
                    present: true,
                    value: [{ id: 'n1', pitch: 60, velocity: 100, startBeat: 4 / 3, duration: 0.25 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
        };
        const tripletLoopEndPre = projectFrozenMidiTakeWindow({
            source: tripletLoopEndSource,
            fragment: { startBeat: 4 / 3, endBeat: 5 / 3, loopEnabled: true, loopLength: 1 / 3 },
            absoluteOccurrenceIndex: 0,
            fromBeat: 4 / 3,
            toBeat: 5 / 3,
        });
        expect(tripletLoopEndPre?.notes).toEqual([]);
        const tripletLoopEndPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['clip-src'],
            copies: [
                {
                    sourceClipId: 'clip-src',
                    targetClipId: 'frag-triplet-fab',
                    frozenSource: tripletLoopEndSource,
                    fragmentStartBeat: 4 / 3,
                    fragmentEndBeat: 5 / 3,
                    loopEnabled: true,
                    loopLength: 1 / 3,
                },
            ],
        });
        expect(tripletLoopEndPlan).not.toBeNull();
        const tripletLoopEndNotes = tripletLoopEndPlan!.next.clips.find((c) => c.clipId === 'frag-triplet-fab')!.data
            .notes.value;
        expect(
            projectMidiClipPlayback({
                notes: tripletLoopEndNotes,
                controlChanges: [],
                clip: {
                    id: 'frag-triplet-fab',
                    startBeat: 4 / 3,
                    endBeat: 5 / 3,
                    midiOffsetBeats: 1,
                    loopEnabled: true,
                    loopLength: 1 / 3,
                },
            }).notes
        ).toEqual([]);

        // 1b. Finding 1 Input B (multi-repeat k = 5 drop WITH pitch bend present):
        // Repeat 5 ([2.2, 2.5)) emits a ~0.1-beat note pre-flatten that post-flatten drops -> must refuse (`null`).
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-src'],
                copies: [
                    {
                        sourceClipId: 'clip-src',
                        targetClipId: 'frag-k5-drop',
                        frozenSource: {
                            sourceClipId: 'clip-src',
                            sourceEntryBeat: 0.3,
                            sourceEndBeat: 1.5,
                            phaseHeadBeat: 0.1,
                            passLengthBeats: 1.2,
                            rows: {
                                notes: {
                                    present: true,
                                    value: [{ id: 'n1', pitch: 60, velocity: 100, startBeat: 1.2, duration: 0.1 }],
                                },
                                controlChanges: { present: false, value: [] },
                                pitchBends: {
                                    present: true,
                                    value: [{ id: 'pb1', beat: 1, value: 1024, channel: 0 }],
                                },
                            },
                        },
                        fragmentStartBeat: 0.7,
                        fragmentEndBeat: 2.5,
                        loopEnabled: true,
                        loopLength: 0.3,
                    },
                ],
            })
        ).toBeNull();

        // 1c. Positive control: normal looped frozen take with matching notes across 6 repeats succeeds,
        // and out-of-order same-channel, same-controller CCs in source (beat 2 listed before beat 1) succeed.
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-src'],
                copies: [
                    {
                        sourceClipId: 'clip-src',
                        targetClipId: 'frag-loop-ok',
                        frozenSource: {
                            sourceClipId: 'clip-src',
                            sourceEntryBeat: 0,
                            sourceEndBeat: 4,
                            phaseHeadBeat: 0,
                            passLengthBeats: 4,
                            rows: {
                                notes: {
                                    present: true,
                                    value: [{ id: 'n-ok', pitch: 60, velocity: 100, startBeat: 0.25, duration: 0.25 }],
                                },
                                controlChanges: {
                                    present: true,
                                    value: [
                                        { id: 'cc-late', controller: 64, value: 0, beat: 0.75, channel: 0 },
                                        { id: 'cc-early', controller: 64, value: 127, beat: 0.25, channel: 0 },
                                    ],
                                },
                                pitchBends: { present: false, value: [] },
                            },
                        },
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 6,
                        loopEnabled: true,
                        loopLength: 1,
                    },
                ],
            })
        ).not.toBeNull();

        // 2. `duplicateNote` (`structuredClone(note)`): mutating nested expression curves on one target copy
        // leaves live source, `previous` snapshot, `frozenSource.rows.notes.value`, and sibling copy untouched.
        const liveExprNote = {
            id: 'n-live-expr',
            pitch: 60,
            startBeat: 0.5,
            duration: 1,
            velocity: 100,
            expression: {
                pitchBend: [{ offsetBeats: 0.25, value: 1000 }],
                pressure: [{ offsetBeats: 0.25, value: 80 }],
                slide: [{ offsetBeats: 0.25, value: 64 }],
            },
        };
        midiStore.set({
            notesByClipId: { 'clip-live': [liveExprNote] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const livePlan = prepareMidiClipFanOutState({
            sourceClipIds: ['clip-live'],
            copies: [
                { sourceClipId: 'clip-live', targetClipId: 'frag-live-a' },
                { sourceClipId: 'clip-live', targetClipId: 'frag-live-b' },
            ],
        });
        expect(livePlan).not.toBeNull();
        const liveCopyA = livePlan!.next.clips.find((c) => c.clipId === 'frag-live-a')!.data.notes.value[0]!;
        const liveCopyB = livePlan!.next.clips.find((c) => c.clipId === 'frag-live-b')!.data.notes.value[0]!;
        const livePrev = livePlan!.previous.clips.find((c) => c.clipId === 'clip-live')!.data.notes.value[0]!;
        Object.assign(liveCopyA.expression!.pitchBend![0]!, { value: -9999 });
        liveCopyA.expression!.pressure!.push({ offsetBeats: 0.5, value: 120 });
        Object.assign(liveCopyA.expression!.slide![0]!, { value: 0 });
        expect(liveExprNote.expression.pitchBend[0]!.value).toBe(1000);
        expect(liveExprNote.expression.pressure).toHaveLength(1);
        expect(liveExprNote.expression.slide[0]!.value).toBe(64);
        expect(livePrev.expression!.pitchBend![0]!.value).toBe(1000);
        expect(liveCopyB.expression!.pitchBend![0]!.value).toBe(1000);
        expect(liveCopyB.expression!.pressure).toHaveLength(1);
        expect(liveCopyB.expression!.slide![0]!.value).toBe(64);

        const frozenExprNote = {
            id: 'n-frozen-expr',
            pitch: 64,
            startBeat: 0.5,
            duration: 1,
            velocity: 100,
            expression: {
                pitchBend: [{ offsetBeats: 0.25, value: 1500 }],
                pressure: [{ offsetBeats: 0.25, value: 90 }],
                slide: [{ offsetBeats: 0.25, value: 70 }],
            },
        };
        const frozenExprSource = {
            sourceClipId: 'orig-expr',
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            rows: {
                notes: { present: true, value: [frozenExprNote] },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
        };
        midiStore.set({ notesByClipId: { 'clip-frozen': [] }, ccByClipId: {}, pitchBendByClipId: {} });
        const frozenPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['clip-frozen'],
            copies: [
                {
                    sourceClipId: 'clip-frozen',
                    targetClipId: 'frag-frz-a',
                    frozenSource: frozenExprSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 2,
                },
                {
                    sourceClipId: 'clip-frozen',
                    targetClipId: 'frag-frz-b',
                    frozenSource: frozenExprSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 2,
                },
            ],
        });
        expect(frozenPlan).not.toBeNull();
        const frozenCopyA = frozenPlan!.next.clips.find((c) => c.clipId === 'frag-frz-a')!.data.notes.value[0]!;
        const frozenCopyB = frozenPlan!.next.clips.find((c) => c.clipId === 'frag-frz-b')!.data.notes.value[0]!;
        Object.assign(frozenCopyA.expression!.pitchBend![0]!, { value: -8888 });
        frozenCopyA.expression!.pressure!.push({ offsetBeats: 0.5, value: 127 });
        Object.assign(frozenCopyA.expression!.slide![0]!, { value: 1 });
        expect(frozenExprSource.rows.notes.value[0]!.expression.pitchBend[0]!.value).toBe(1500);
        expect(frozenExprSource.rows.notes.value[0]!.expression.pressure).toHaveLength(1);
        expect(frozenExprSource.rows.notes.value[0]!.expression.slide[0]!.value).toBe(70);
        expect(frozenCopyB.expression!.pitchBend![0]!.value).toBe(1500);
        expect(frozenCopyB.expression!.pressure).toHaveLength(1);
        expect(frozenCopyB.expression!.slide![0]!.value).toBe(70);
    });

    it('checks dropped trailing repeats for note and bend-owner parity and guards closing-line endBeat and non-empty span', () => {
        // 1. Sub-noise trailing overshoot on [0.3, 0.9), loopLength 0.3 drops the 1.11e-16 Repeat 2:
        // both pre-flatten and post-flatten emit only 2 notes (0.3, 0.6) with no phantom 3rd note -> lossless.
        midiStore.set({ notesByClipId: { 'clip-src': [] }, ccByClipId: {}, pitchBendByClipId: {} });
        const trailingExactPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['clip-src'],
            copies: [
                {
                    sourceClipId: 'clip-src',
                    targetClipId: 'frag-trailing-phantom',
                    frozenSource: {
                        sourceClipId: 'clip-src',
                        sourceEntryBeat: 0.2,
                        sourceEndBeat: 0.5,
                        phaseHeadBeat: 0.5,
                        passLengthBeats: 0.3,
                        rows: {
                            notes: {
                                present: true,
                                value: [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.1, velocity: 100 }],
                            },
                            controlChanges: { present: false, value: [] },
                            pitchBends: { present: false, value: [] },
                        },
                    },
                    fragmentStartBeat: 0.3,
                    fragmentEndBeat: 0.9,
                    loopEnabled: true,
                    loopLength: 0.3,
                },
            ],
        });
        expect(trailingExactPlan).not.toBeNull();
        const trailingExactData = trailingExactPlan!.next.clips.find((c) => c.clipId === 'frag-trailing-phantom')!.data;
        expect(trailingExactData.notes.value.map((n) => [n.pitch, n.startBeat, n.duration])).toEqual([[60, 0, 0.1]]);
        expect(trailingExactData.controlChanges.value).toEqual([]);
        const trailingExactPlayback = projectMidiClipPlayback({
            notes: trailingExactData.notes.value,
            controlChanges: [],
            clip: {
                id: 'frag-trailing-phantom',
                startBeat: 0.3,
                endBeat: 0.9,
                midiOffsetBeats: 0,
                loopEnabled: true,
                loopLength: 0.3,
            },
        });
        expect(trailingExactPlayback.notes.map((n) => n.startBeat)).toEqual([0.3, 0.6]);

        // 2. Finding 1 Input 2 (bend-owner inversion on sub-tolerance dropped trailing repeat):
        // Clip A [0, 4 + 5e-10), loopLength 4 has Repeat 1 [4, 4 + 5e-10) in droppedTrailingRepeats.
        // Overlapping Clip B [2, 4) holds bend at 3.5: pre-flatten has recordedOwnBendBeat = 3 < 3.5 (channel wins),
        // post-flatten has ownBendBeat = 4 > 3.5 (note wins) -> must refuse (`null`).
        midiStore.set({
            notesByClipId: { 'clip-a': [], 'clip-b': [] },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-b': [{ id: 'pb', beat: 3.5, value: -4096, channel: 0 }],
            },
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-a', 'clip-b'],
                copies: [
                    {
                        sourceClipId: 'clip-a',
                        targetClipId: 'frag-trailing-a',
                        frozenSource: {
                            sourceClipId: 'clip-a',
                            sourceEntryBeat: 0,
                            sourceEndBeat: 4,
                            phaseHeadBeat: 0,
                            passLengthBeats: 4,
                            readStartBeat: 0,
                            rows: {
                                notes: {
                                    present: true,
                                    value: [
                                        {
                                            id: 'n1',
                                            pitch: 60,
                                            startBeat: -1,
                                            duration: 2,
                                            velocity: 100,
                                            pitchBend: 1000,
                                            channel: 0,
                                        },
                                    ],
                                },
                                controlChanges: { present: false, value: [] },
                                pitchBends: { present: false, value: [] },
                            },
                        },
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4 + 5e-10,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                    {
                        sourceClipId: 'clip-b',
                        targetClipId: 'frag-trailing-b',
                        fragmentStartBeat: 2,
                        fragmentEndBeat: 4,
                        midiOffsetBeats: 2,
                    },
                ],
            })
        ).toBeNull();

        // 3. Finding 2 (`resolvePreFlattenClosingLine`: `Math.abs(lastRepeat.endBeat - fragmentEndBeat) <= LOOP_MODULO_NOISE_TOLERANCE`):
        // Repeat 2 [1.2, 1.2 + 5e-10) (> 1e-12, <= 1e-9) is dropped; Repeat 1 ends at 1.2 (> 1e-12 from fragmentEndBeat)
        // while `lastVisibleEnd + beatOffset === 101.2 + (-100)` is within SAME_BEAT_TOLERANCE of fragmentEndBeat. Must strip lift and succeed.
        midiStore.set({ notesByClipId: { 'clip-src': [] }, ccByClipId: {}, pitchBendByClipId: {} });
        const endBeatPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['clip-src'],
            copies: [
                {
                    sourceClipId: 'clip-src',
                    targetClipId: 'frag-closing-endbeat',
                    frozenSource: {
                        sourceClipId: 'clip-src',
                        sourceEntryBeat: 100.6,
                        sourceEndBeat: 101.2,
                        phaseHeadBeat: 0,
                        passLengthBeats: 1,
                        readEndBeat: 101.2,
                        rows: {
                            notes: { present: false, value: [] },
                            controlChanges: {
                                present: true,
                                value: [{ id: 'cc-lift', controller: 64, value: 0, beat: 101.2, channel: 0 }],
                            },
                            pitchBends: { present: false, value: [] },
                        },
                    },
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 1.2 + 5e-10,
                    loopEnabled: true,
                    loopLength: 0.6,
                },
            ],
        });
        expect(endBeatPlan).not.toBeNull();
        const endBeatCcs = endBeatPlan!.next.clips.find((c) => c.clipId === 'frag-closing-endbeat')!.data.controlChanges
            .value;
        expect(
            projectClipControllerEvents({
                controlChanges: endBeatCcs,
                clip: {
                    startBeat: 0,
                    endBeat: 1.2 + 5e-10,
                    midiOffsetBeats: 100.6,
                    loopEnabled: true,
                    loopLength: 0.6,
                },
                fromBeat: 0,
                toBeat: 1.2 + 5e-10,
            })
        ).toEqual([]);

        // 4. Finding 3 (`resolvePreFlattenClosingLine`: `lastVisibleStart < lastVisibleEnd &&`):
        // Repeat 1 [4, 5) has lastVisibleStart = 1 === lastVisibleEnd = 1 while `1 + 4 === 5 === fragmentEndBeat`.
        // Must strip lift and succeed with empty emitted controls.
        const emptySpanPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['clip-src'],
            copies: [
                {
                    sourceClipId: 'clip-src',
                    targetClipId: 'frag-closing-emptyspan',
                    frozenSource: {
                        sourceClipId: 'clip-src',
                        sourceEntryBeat: 0,
                        sourceEndBeat: 4,
                        phaseHeadBeat: 0,
                        passLengthBeats: 4,
                        readStartBeat: 1,
                        readEndBeat: 1 + 1.5e-9,
                        rows: {
                            notes: { present: false, value: [] },
                            controlChanges: {
                                present: true,
                                value: [{ id: 'cc-lift', controller: 64, value: 0, beat: 1 + 0.7e-9, channel: 0 }],
                            },
                            pitchBends: { present: false, value: [] },
                        },
                    },
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 5,
                    loopEnabled: true,
                    loopLength: 4,
                },
            ],
        });
        expect(emptySpanPlan).not.toBeNull();
        const emptySpanCcs = emptySpanPlan!.next.clips.find((c) => c.clipId === 'frag-closing-emptyspan')!.data
            .controlChanges.value;
        expect(
            projectClipControllerEvents({
                controlChanges: emptySpanCcs,
                clip: {
                    startBeat: 0,
                    endBeat: 5,
                    midiOffsetBeats: 0,
                    loopEnabled: true,
                    loopLength: 4,
                },
                fromBeat: 0,
                toBeat: 5,
            })
        ).toEqual([]);
    });

    it('preserves lossless sub-tolerance loop-end closing lifts and closing-only partial final repeats', () => {
        // 1. Finding 1: readEndBeat = 4 - 1.5e-9 on [0, 8 - 1.5e-9) loopLength 4 with pedal lift at 4 - 0.6e-9.
        // Repeat 0 drops the lift both pre-flatten and post-flatten (>= loopEnd - tol), and Repeat 1 emits the
        // closing lift at 8 - 1.5e-9 on both paths -> lossless, must succeed.
        midiStore.set({ notesByClipId: { 'clip-src': [] }, ccByClipId: {}, pitchBendByClipId: {} });
        const nearLoopEndLiftSource = {
            sourceClipId: 'clip-src',
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readEndBeat: 4 - 1.5e-9,
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-lift', controller: 64, value: 0, beat: 4 - 0.6e-9, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
        };
        const nearLoopEndFragment = {
            startBeat: 0,
            endBeat: 8 - 1.5e-9,
            loopEnabled: true,
            loopLength: 4,
        };
        const nearLoopEndPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['clip-src'],
            copies: [
                {
                    sourceClipId: 'clip-src',
                    targetClipId: 'frag-near-loop-end-lift',
                    frozenSource: nearLoopEndLiftSource,
                    fragmentStartBeat: nearLoopEndFragment.startBeat,
                    fragmentEndBeat: nearLoopEndFragment.endBeat,
                    loopEnabled: nearLoopEndFragment.loopEnabled,
                    loopLength: nearLoopEndFragment.loopLength,
                },
            ],
        });
        expect(nearLoopEndPlan).not.toBeNull();
        const nearLoopEndPreRepeat0 = projectFrozenMidiTakeWindow({
            source: nearLoopEndLiftSource,
            fragment: nearLoopEndFragment,
            absoluteOccurrenceIndex: 0,
            fromBeat: nearLoopEndFragment.startBeat,
            toBeat: nearLoopEndFragment.endBeat,
        })!;
        const nearLoopEndPreRepeat1 = projectFrozenMidiTakeWindow({
            source: nearLoopEndLiftSource,
            fragment: nearLoopEndFragment,
            absoluteOccurrenceIndex: 1,
            fromBeat: nearLoopEndFragment.startBeat,
            toBeat: nearLoopEndFragment.endBeat,
        })!;
        expect(nearLoopEndPreRepeat0.controlChanges).toEqual([]);
        expect(nearLoopEndPreRepeat0.closingControlChanges).toEqual([]);
        expect(nearLoopEndPreRepeat1.controlChanges).toEqual([]);
        expect(nearLoopEndPreRepeat1.closingControlChanges).toMatchObject([
            { controller: 64, value: 0, beat: 8 - 1.5e-9, channel: 0 },
        ]);
        const nearLoopEndCcs = nearLoopEndPlan!.next.clips.find((c) => c.clipId === 'frag-near-loop-end-lift')!.data
            .controlChanges.value;
        expect(
            projectClipControllerEvents({
                controlChanges: nearLoopEndCcs,
                clip: { ...nearLoopEndFragment, midiOffsetBeats: 0 },
                fromBeat: nearLoopEndFragment.startBeat,
                toBeat: nearLoopEndFragment.endBeat,
            }).map(({ controller, value, beat, closesClip }) => ({ controller, value, beat, closesClip }))
        ).toEqual([{ controller: 64, value: 0, beat: 8 - 1.5e-9, closesClip: true }]);

        // 2. Finding 2: readStartBeat = 2 on [0, 6 + 0.5e-9) loopLength 4 with pedal lift at 2 + 0.5e-9.
        // Repeat 0 emits the CC at 2 + 0.5e-9 both pre- and post-flatten and Repeat 1 emits the closing lift at
        // 6 + 0.5e-9 both pre- and post-flatten -> lossless, must succeed.
        const closingOnlyPartialSource = {
            sourceClipId: 'clip-src',
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 2,
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-closing-only', controller: 64, value: 0, beat: 2 + 0.5e-9, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
        };
        const closingOnlyPartialFragment = {
            startBeat: 0,
            endBeat: 6 + 0.5e-9,
            loopEnabled: true,
            loopLength: 4,
        };
        const closingOnlyPartialPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['clip-src'],
            copies: [
                {
                    sourceClipId: 'clip-src',
                    targetClipId: 'frag-closing-only-partial',
                    frozenSource: closingOnlyPartialSource,
                    fragmentStartBeat: closingOnlyPartialFragment.startBeat,
                    fragmentEndBeat: closingOnlyPartialFragment.endBeat,
                    loopEnabled: closingOnlyPartialFragment.loopEnabled,
                    loopLength: closingOnlyPartialFragment.loopLength,
                },
            ],
        });
        expect(closingOnlyPartialPlan).not.toBeNull();
        const closingOnlyPreRepeat0 = projectFrozenMidiTakeWindow({
            source: closingOnlyPartialSource,
            fragment: closingOnlyPartialFragment,
            absoluteOccurrenceIndex: 0,
            fromBeat: closingOnlyPartialFragment.startBeat,
            toBeat: closingOnlyPartialFragment.endBeat,
        })!;
        const closingOnlyPreRepeat1 = projectFrozenMidiTakeWindow({
            source: closingOnlyPartialSource,
            fragment: closingOnlyPartialFragment,
            absoluteOccurrenceIndex: 1,
            fromBeat: closingOnlyPartialFragment.startBeat,
            toBeat: closingOnlyPartialFragment.endBeat,
        })!;
        expect(closingOnlyPreRepeat0.controlChanges).toMatchObject([
            { controller: 64, value: 0, beat: 2 + 0.5e-9, channel: 0 },
        ]);
        expect(closingOnlyPreRepeat0.closingControlChanges).toEqual([]);
        expect(closingOnlyPreRepeat1.controlChanges).toEqual([]);
        expect(closingOnlyPreRepeat1.closingControlChanges).toMatchObject([
            { controller: 64, value: 0, beat: 6 + 0.5e-9, channel: 0 },
        ]);
        const closingOnlyPartialCcs = closingOnlyPartialPlan!.next.clips.find(
            (c) => c.clipId === 'frag-closing-only-partial'
        )!.data.controlChanges.value;
        expect(
            projectClipControllerEvents({
                controlChanges: closingOnlyPartialCcs,
                clip: { ...closingOnlyPartialFragment, midiOffsetBeats: 0 },
                fromBeat: closingOnlyPartialFragment.startBeat,
                toBeat: closingOnlyPartialFragment.endBeat,
            }).map(({ controller, value, beat, closesClip }) => ({ controller, value, beat, closesClip }))
        ).toEqual([
            { controller: 64, value: 0, beat: 2 + 0.5e-9, closesClip: false },
            { controller: 64, value: 0, beat: 6 + 0.5e-9, closesClip: true },
        ]);
    });

    it('preserves duplicate-lane head CCs, closing sustain lifts, and decimal looping repeats in materializeFrozenMidiTakeRows and parity check', () => {
        const dupHeadSource = {
            sourceClipId: 'orig-dup-head-cc',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'mod-1', controller: 1, value: 20, channel: 0, beat: 0.05 },
                        { id: 'mod-2', controller: 1, value: 80, channel: 0, beat: 0.05 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0.05,
            sourceEndBeat: 1.05,
            phaseHeadBeat: 1,
            passLengthBeats: 1,
        };
        const dupHeadMaterialized = materializeFrozenMidiTakeRows({
            source: dupHeadSource,
            fragmentStartBeat: 1,
            fragmentEndBeat: 2,
        });
        expect(dupHeadMaterialized).not.toBeNull();
        expect(dupHeadMaterialized!.controlChanges.map((row) => [row.id, row.value])).toEqual([
            ['mod-1', 20],
            ['mod-2', 80],
        ]);
        expect(
            verifyFrozenControllerAndBendParity({
                source: dupHeadSource,
                fragmentStartBeat: 1,
                fragmentEndBeat: 2,
                clipOrder: 0,
                fragmentStartInSource: dupHeadMaterialized!.fragmentStartInSource,
                repeats: dupHeadMaterialized!.repeats,
                materializedNotes: dupHeadMaterialized!.notes,
                materializedControlChanges: dupHeadMaterialized!.controlChanges,
                materializedPitchBends: dupHeadMaterialized!.pitchBends,
            })
        ).not.toBeNull();

        const closingLiftSource = {
            sourceClipId: 'orig-closing-lift-drift',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'lift', controller: 64, value: 0, channel: 0, beat: 0.15 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0.05,
            sourceEndBeat: 0.15,
            phaseHeadBeat: 0,
            passLengthBeats: 0.1,
        };
        const closingLiftMaterialized = materializeFrozenMidiTakeRows({
            source: closingLiftSource,
            fragmentStartBeat: 0,
            fragmentEndBeat: 0.1,
        });
        expect(closingLiftMaterialized).not.toBeNull();
        expect(closingLiftMaterialized!.controlChanges.map((row) => [row.id, row.beat])).toEqual([['lift', 0.15]]);
        expect(
            verifyFrozenControllerAndBendParity({
                source: closingLiftSource,
                fragmentStartBeat: 0,
                fragmentEndBeat: 0.1,
                clipOrder: 0,
                fragmentStartInSource: closingLiftMaterialized!.fragmentStartInSource,
                repeats: closingLiftMaterialized!.repeats,
                materializedNotes: closingLiftMaterialized!.notes,
                materializedControlChanges: closingLiftMaterialized!.controlChanges,
                materializedPitchBends: closingLiftMaterialized!.pitchBends,
            })
        ).not.toBeNull();

        const repeat60Source = {
            sourceClipId: 'orig-repeat-06',
            rows: {
                notes: {
                    present: true,
                    value: [{ id: 'main', pitch: 60, startBeat: 0.05, duration: 0.2, velocity: 100 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0.05,
            sourceEndBeat: 0.65,
            phaseHeadBeat: 0.05,
            passLengthBeats: 0.6,
        };
        const repeat60Materialized = materializeFrozenMidiTakeRows({
            source: repeat60Source,
            fragmentStartBeat: 0.05,
            fragmentEndBeat: 1.25,
            loopEnabled: true,
            loopLength: 0.6,
        });
        expect(repeat60Materialized).not.toBeNull();
        expect(repeat60Materialized!.notes.map((row) => [row.id, row.startBeat, row.duration])).toEqual([
            ['main', 0.05, 0.2],
        ]);
        expect(
            verifyFrozenControllerAndBendParity({
                source: repeat60Source,
                fragmentStartBeat: 0.05,
                fragmentEndBeat: 1.25,
                loopEnabled: true,
                loopLength: 0.6,
                clipOrder: 0,
                fragmentStartInSource: repeat60Materialized!.fragmentStartInSource,
                repeats: repeat60Materialized!.repeats,
                materializedNotes: repeat60Materialized!.notes,
                materializedControlChanges: repeat60Materialized!.controlChanges,
                materializedPitchBends: repeat60Materialized!.pitchBends,
            })
        ).not.toBeNull();

        const repeat30Source = {
            sourceClipId: 'orig-repeat-03',
            rows: {
                notes: {
                    present: true,
                    value: [
                        { id: 'inside', pitch: 60, startBeat: 0.1, duration: 0.15, velocity: 100 },
                        { id: 'at-loop-end', pitch: 64, startBeat: 0.35, duration: 0.2, velocity: 100 },
                    ],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0.05,
            sourceEndBeat: 0.35,
            phaseHeadBeat: 0.05,
            passLengthBeats: 0.3,
        };
        const repeat30Materialized = materializeFrozenMidiTakeRows({
            source: repeat30Source,
            fragmentStartBeat: 0.05,
            fragmentEndBeat: 0.95,
            loopEnabled: true,
            loopLength: 0.3,
        });
        expect(repeat30Materialized).not.toBeNull();
        expect(repeat30Materialized!.notes.map((row) => [row.id, row.startBeat, row.duration])).toEqual([
            ['inside', 0.1, 0.15],
            ['at-loop-end', 0.35, 0.2],
        ]);
        expect(
            verifyFrozenControllerAndBendParity({
                source: repeat30Source,
                fragmentStartBeat: 0.05,
                fragmentEndBeat: 0.95,
                loopEnabled: true,
                loopLength: 0.3,
                clipOrder: 0,
                fragmentStartInSource: repeat30Materialized!.fragmentStartInSource,
                repeats: repeat30Materialized!.repeats,
                materializedNotes: repeat30Materialized!.notes,
                materializedControlChanges: repeat30Materialized!.controlChanges,
                materializedPitchBends: repeat30Materialized!.pitchBends,
            })
        ).not.toBeNull();
    });

    it('preserves closing sustain lifts and avoids sub-noise trailing repeats when materializing [0.05, 0.65) and [0.3, 0.9) decimal loops', () => {
        const closingLiftSource = {
            sourceClipId: 'orig-closing-03',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'closing-lift', controller: 64, value: 0, channel: 0, beat: 0.35 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0.05,
            sourceEndBeat: 0.35,
            phaseHeadBeat: 0.05,
            passLengthBeats: 0.3,
        };
        const closingLiftMaterialized = materializeFrozenMidiTakeRows({
            source: closingLiftSource,
            fragmentStartBeat: 0.05,
            fragmentEndBeat: 0.65,
            loopEnabled: true,
            loopLength: 0.3,
        });
        expect(closingLiftMaterialized).not.toBeNull();
        expect(closingLiftMaterialized!.controlChanges.map((row) => [row.id, row.beat])).toEqual([
            ['closing-lift', 0.35],
        ]);
        expect(
            verifyFrozenControllerAndBendParity({
                source: closingLiftSource,
                fragmentStartBeat: 0.05,
                fragmentEndBeat: 0.65,
                loopEnabled: true,
                loopLength: 0.3,
                clipOrder: 0,
                fragmentStartInSource: closingLiftMaterialized!.fragmentStartInSource,
                repeats: closingLiftMaterialized!.repeats,
                materializedNotes: closingLiftMaterialized!.notes,
                materializedControlChanges: closingLiftMaterialized!.controlChanges,
                materializedPitchBends: closingLiftMaterialized!.pitchBends,
            })
        ).not.toBeNull();

        const seamLoopSource = {
            sourceClipId: 'orig-seam-03-09',
            rows: {
                notes: {
                    present: true,
                    value: [{ id: 'head-note', pitch: 60, startBeat: 0.3, duration: 0.1, velocity: 100 }],
                },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'head-cc', controller: 1, value: 64, channel: 0, beat: 0.3 },
                        { id: 'closing-lift', controller: 64, value: 0, channel: 0, beat: 0.6 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0.3,
            sourceEndBeat: 0.6,
            phaseHeadBeat: 0.3,
            passLengthBeats: 0.3,
        };
        const seamLoopMaterialized = materializeFrozenMidiTakeRows({
            source: seamLoopSource,
            fragmentStartBeat: 0.3,
            fragmentEndBeat: 0.9,
            loopEnabled: true,
            loopLength: 0.3,
        });
        expect(seamLoopMaterialized).not.toBeNull();
        expect(seamLoopMaterialized!.repeats.map((r) => [r.absoluteOccurrenceIndex, r.startBeat, r.endBeat])).toEqual([
            [0, 0.3, 0.6],
            [1, 0.6, 0.9],
        ]);
        expect(seamLoopMaterialized!.notes.map((row) => [row.id, row.startBeat, row.duration])).toEqual([
            ['head-note', 0.3, 0.1],
        ]);
        expect(seamLoopMaterialized!.controlChanges.map((row) => [row.id, row.beat])).toEqual([
            ['head-cc', 0.3],
            ['closing-lift', 0.6],
        ]);
        expect(
            verifyFrozenControllerAndBendParity({
                source: seamLoopSource,
                fragmentStartBeat: 0.3,
                fragmentEndBeat: 0.9,
                loopEnabled: true,
                loopLength: 0.3,
                clipOrder: 0,
                fragmentStartInSource: seamLoopMaterialized!.fragmentStartInSource,
                repeats: seamLoopMaterialized!.repeats,
                materializedNotes: seamLoopMaterialized!.notes,
                materializedControlChanges: seamLoopMaterialized!.controlChanges,
                materializedPitchBends: seamLoopMaterialized!.pitchBends,
            })
        ).not.toBeNull();
    });

    it('losslessly flattens [0.05, 0.65) and [0.05, 1.25) 0.3-beat loops without phantom at-loop-end slivers', () => {
        midiStore.set({ notesByClipId: { 'clip-src': [] }, ccByClipId: {}, pitchBendByClipId: {} });
        const decimalSource = {
            sourceClipId: 'clip-src',
            sourceEntryBeat: 0.05,
            sourceEndBeat: 0.35,
            phaseHeadBeat: 0.05,
            passLengthBeats: 0.3,
            rows: {
                notes: {
                    present: true,
                    value: [
                        { id: 'inside', pitch: 60, startBeat: 0.1, duration: 0.15, velocity: 100 },
                        { id: 'at-loop-end', pitch: 64, startBeat: 0.35, duration: 0.2, velocity: 100 },
                    ],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
        };

        for (const [endBeat, occurrences, expectedStartBeats] of [
            [0.65, [0, 1], [0.1, 0.4]],
            [1.25, [0, 1, 2, 3], [0.1, 0.4, 0.7, 1.0]],
        ] as const) {
            const fragment = {
                startBeat: 0.05,
                endBeat,
                loopEnabled: true,
                loopLength: 0.3,
            };
            const preStarts = occurrences.flatMap((occurrence) =>
                projectFrozenMidiTakeWindow({
                    source: decimalSource,
                    fragment,
                    absoluteOccurrenceIndex: occurrence,
                    fromBeat: fragment.startBeat,
                    toBeat: fragment.endBeat,
                })!.notes.map((n) => Number(n.startBeat.toFixed(12)))
            );
            expect(preStarts).toEqual([...expectedStartBeats]);

            const plan = prepareMidiClipFanOutState({
                sourceClipIds: ['clip-src'],
                copies: [
                    {
                        sourceClipId: 'clip-src',
                        targetClipId: `frag-${endBeat}`,
                        frozenSource: decimalSource,
                        fragmentStartBeat: 0.05,
                        fragmentEndBeat: endBeat,
                        loopEnabled: true,
                        loopLength: 0.3,
                    },
                ],
            });
            expect(plan).not.toBeNull();
            const flattenedNotes = plan!.next.clips.find((c) => c.clipId === `frag-${endBeat}`)!.data.notes.value;
            const postFlatten = projectMidiClipPlayback({
                notes: flattenedNotes,
                controlChanges: [],
                clip: {
                    id: `frag-${endBeat}`,
                    startBeat: 0.05,
                    endBeat,
                    midiOffsetBeats: 0.05,
                    loopEnabled: true,
                    loopLength: 0.3,
                },
            });
            expect(postFlatten.notes.map((n) => Number(n.startBeat.toFixed(12)))).toEqual([...expectedStartBeats]);
        }
    });
});

describe('materializeFrozenMidiTakeRows on a loop whose fragment end rounds past it', () => {
    it('flattens the take to rows', () => {
        const materialized = materializeFrozenMidiTakeRows({
            source: {
                sourceClipId: 'original',
                sourceEntryBeat: 0,
                sourceEndBeat: 64,
                phaseHeadBeat: 10_000,
                passLengthBeats: 64,
                rows: {
                    notes: {
                        present: true,
                        value: [
                            { id: 'head', pitch: 60, startBeat: 0, duration: 0.25, velocity: 100 },
                            { id: 'next-step', pitch: 60, startBeat: 2 / 3, duration: 0.25, velocity: 100 },
                        ],
                    },
                    controlChanges: { present: false, value: [] },
                    pitchBends: { present: false, value: [] },
                },
            },
            fragmentStartBeat: 10_000,
            fragmentEndBeat: 10_000 + 4 / 3,
            loopEnabled: true,
            loopLength: 2 / 3,
        });

        expect(materialized).not.toBeNull();
    });
});

describe('materializeFrozenMidiTakeRows on a last repeat that ends float steps short of its fragment', () => {
    it('keeps the pedal lift stored on the loop end', () => {
        const materialized = materializeFrozenMidiTakeRows({
            source: {
                sourceClipId: 'original',
                sourceEntryBeat: 0,
                sourceEndBeat: 64,
                phaseHeadBeat: 10_000,
                passLengthBeats: 64,
                rows: {
                    notes: { present: true, value: [] },
                    controlChanges: {
                        present: true,
                        value: [
                            { id: 'press', controller: 64, value: 127, channel: 0, beat: 1 / 15 },
                            { id: 'lift', controller: 64, value: 0, channel: 0, beat: 2 / 3 },
                        ],
                    },
                    pitchBends: { present: false, value: [] },
                },
            },
            fragmentStartBeat: 10_000,
            fragmentEndBeat: 10_000 + 4 / 3,
            loopEnabled: true,
            loopLength: 2 / 3,
        });

        expect(materialized?.controlChanges.filter((row) => row.value === 0).map((row) => row.beat)).toEqual([2 / 3]);
    });
});

describe('materializeFrozenMidiTakeRows on a fragment whose trailing repeat is dropped', () => {
    it('strips the pedal lift stored on the loop end', () => {
        const materialized = materializeFrozenMidiTakeRows({
            source: {
                sourceClipId: 'original',
                sourceEntryBeat: 0,
                sourceEndBeat: 4,
                phaseHeadBeat: 0,
                passLengthBeats: 4,
                rows: {
                    notes: { present: true, value: [] },
                    controlChanges: {
                        present: true,
                        value: [
                            { id: 'press', controller: 64, value: 127, channel: 0, beat: 1 },
                            { id: 'lift', controller: 64, value: 0, channel: 0, beat: 4 },
                        ],
                    },
                    pitchBends: { present: false, value: [] },
                },
            },
            fragmentStartBeat: 0,
            fragmentEndBeat: 8 + 5e-10,
            loopEnabled: true,
            loopLength: 4,
        });

        expect(materialized?.controlChanges.map((row) => [row.id, row.beat])).toEqual([['press', 1]]);
    });
});
