import { describe, expect, it } from 'vitest';

import { createStoredBendRangeReader } from '../../useCases/midiClipData/createStoredBendRangeReader';
import { projectChannelBend } from '../../useCases/midiClipData/projectChannelBend';
import { transformMidiGlobalTimeState, type MidiGlobalTimeCommand } from '../transformMidiGlobalTimeState';

import type { MidiStoreState } from '../../stores/midiStore';

function state(overrides: Partial<MidiStoreState> = {}): MidiStoreState {
    return {
        probabilitySeed: 23,
        notesByClipId: {},
        ccByClipId: {},
        pitchBendByClipId: {},
        ...overrides,
    };
}

const straddler = {
    clipId: 'source',
    eligible: true,
    startBeat: 0,
    endBeat: 12,
    midiOffsetBeats: 0,
};

describe('transformMidiGlobalTimeState', () => {
    it('shifts notes, CC, and pitch bend with D2 structural sharing', () => {
        const beforeNote = { id: 'before', pitch: 60, startBeat: 2, duration: 1, velocity: 90 };
        const shiftedNote = { id: 'shift', pitch: 64, startBeat: 5, duration: 1, velocity: 91 };
        const dormantNotes = [{ id: 'dormant', pitch: 50, startBeat: 5, duration: 1, velocity: 80 }];
        const prepared = state({
            notesByClipId: { source: [beforeNote, shiftedNote], dormant: dormantNotes },
            ccByClipId: { source: [{ id: 'cc', controller: 1, value: 64, beat: 5, channel: 1 }] },
            pitchBendByClipId: { source: [{ id: 'pb', value: 4096, beat: 5, channel: 1 }] },
        });

        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [
                {
                    type: 'shift',
                    atBeat: 4,
                    beatDelta: 2,
                    clips: [straddler, { ...straddler, clipId: 'dormant', eligible: false }],
                },
            ],
            targetNoteIds: [],
        });

        expect(result.status).toBe('ready');
        expect(result.hasChanges).toBe(true);
        expect(result.state.notesByClipId.source).toEqual([beforeNote, { ...shiftedNote, startBeat: 7 }]);
        expect(result.state.ccByClipId.source?.[0]?.beat).toBe(7);
        expect(result.state.pitchBendByClipId.source?.[0]?.beat).toBe(7);
        expect(result.state.notesByClipId.source?.[0]).toBe(beforeNote);
        expect(result.state.notesByClipId.dormant).toBe(dormantNotes);
    });

    it('plans and reuses an exact split-right identity before ordered removal', () => {
        const prepared = state({
            notesByClipId: {
                source: [
                    {
                        id: 'straddler',
                        pitch: 67,
                        startBeat: 2,
                        duration: 6,
                        velocity: 88,
                        channel: 9,
                        pressure: 0.4,
                    },
                ],
                right: [{ id: 'existing-right', pitch: 50, startBeat: 0, duration: 1, velocity: 70 }],
                remove: [{ id: 'remove-note', pitch: 60, startBeat: 0, duration: 1, velocity: 90 }],
            },
            ccByClipId: { remove: [{ id: 'cc', controller: 1, value: 2, beat: 0, channel: 1 }] },
            pitchBendByClipId: { remove: [{ id: 'pb', value: 1600, beat: 0, channel: 1 }] },
        });
        const commands = [
            { type: 'split-notes' as const, sourceClipId: 'source', targetClipId: 'right', splitBeat: 4 },
            { type: 'remove-clips' as const, clipIds: ['remove'] },
        ];

        const plan = transformMidiGlobalTimeState({ state: prepared, commands });
        expect(plan.identityRequests).toEqual([
            {
                role: 'split-right',
                sourceClipId: 'source',
                sourceNoteId: 'straddler',
                sourceNoteIndex: 0,
                targetClipId: 'right',
            },
        ]);

        const result = transformMidiGlobalTimeState({ state: prepared, commands, targetNoteIds: ['note-replay'] });
        expect(result.status).toBe('ready');
        expect(result.state.notesByClipId.source?.[0]).toMatchObject({ id: 'straddler', duration: 2, channel: 9 });
        expect(result.state.notesByClipId.right?.[0]?.id).toBe('existing-right');
        expect(result.state.notesByClipId.right?.[1]).toStrictEqual({
            id: 'note-replay',
            pitch: 67,
            startBeat: 0,
            duration: 4,
            velocity: 88,
            probability: 100,
            pressure: 0.4,
            channel: 9,
        });
        expect(result.state.notesByClipId).not.toHaveProperty('remove');
        expect(result.state.ccByClipId).not.toHaveProperty('remove');
        expect(result.state.pitchBendByClipId).not.toHaveProperty('remove');
    });

    it('carries the recorded bend range and articulation onto the split right half', () => {
        // `pitchBendRangeSemitones` is the one MPE field the Web-MIDI recorder
        // actually writes (handleWebMidiNoteOff), and it is what makes a stored
        // `pitchBend` mean anything. Splitting must not strand it on the left.
        const prepared = state({
            notesByClipId: {
                source: [
                    {
                        id: 'expressive',
                        pitch: 72,
                        startBeat: 0,
                        duration: 4,
                        velocity: 100,
                        pitchBend: 0.25,
                        pitchBendRangeSemitones: 48,
                        articulation: 'legato',
                    },
                ],
                right: [],
            },
        });

        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ type: 'split-notes' as const, sourceClipId: 'source', targetClipId: 'right', splitBeat: 2 }],
            targetNoteIds: ['note-right'],
        });

        expect(result.status).toBe('ready');
        expect(result.state.notesByClipId.right?.[0]).toMatchObject({
            pitchBend: 0.25,
            pitchBendRangeSemitones: 48,
            articulation: 'legato',
        });
    });

    it('keeps the recorded loop pass on the split right half', () => {
        const prepared = state({
            notesByClipId: {
                source: [
                    { id: 'recorded', pitch: 60, startBeat: 0, duration: 4, velocity: 100, recordingPassIndex: 1 },
                ],
                right: [],
            },
        });

        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ type: 'split-notes', sourceClipId: 'source', targetClipId: 'right', splitBeat: 2 }],
            targetNoteIds: ['recorded-right'],
        });

        expect(result.status).toBe('ready');
        expect(result.state.notesByClipId.right).toStrictEqual([
            {
                id: 'recorded-right',
                pitch: 60,
                startBeat: 0,
                duration: 2,
                velocity: 100,
                probability: 100,
                recordingPassIndex: 1,
            },
        ]);
    });

    it('keeps loop pass 0 on the split right half, the first take being falsy', () => {
        const prepared = state({
            notesByClipId: {
                source: [{ id: 'first', pitch: 60, startBeat: 0, duration: 4, velocity: 100, recordingPassIndex: 0 }],
                right: [],
            },
        });

        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ type: 'split-notes', sourceClipId: 'source', targetClipId: 'right', splitBeat: 2 }],
            targetNoteIds: ['first-right'],
        });

        expect(result.status).toBe('ready');
        expect(result.state.notesByClipId.right?.[0]).toMatchObject({ recordingPassIndex: 0 });
    });

    it('leaves the split right half without a pass index when the source note has none', () => {
        const prepared = state({
            notesByClipId: {
                source: [{ id: 'manual', pitch: 60, startBeat: 0, duration: 4, velocity: 100 }],
                right: [],
            },
        });

        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ type: 'split-notes', sourceClipId: 'source', targetClipId: 'right', splitBeat: 2 }],
            targetNoteIds: ['manual-right'],
        });

        expect(result.status).toBe('ready');
        expect(result.state.notesByClipId.right).toStrictEqual([
            { id: 'manual-right', pitch: 60, startBeat: 0, duration: 2, velocity: 100, probability: 100 },
        ]);
    });

    it('omits absent split-right optionals and preserves every defined zero value', () => {
        const prepared = state({
            notesByClipId: {
                source: [
                    { id: 'ordinary', pitch: 60, startBeat: 0, duration: 4, velocity: 80 },
                    {
                        id: 'expressive',
                        pitch: 64,
                        startBeat: 1,
                        duration: 4,
                        velocity: 81,
                        probability: 0,
                        pressure: 0,
                        slide: 0,
                        pitchBend: 0,
                        pitchBendRangeSemitones: 0,
                        channel: 0,
                        articulation: 'legato',
                    },
                ],
            },
        });

        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ type: 'split-notes', sourceClipId: 'source', targetClipId: 'right', splitBeat: 2 }],
            targetNoteIds: ['ordinary-right', 'expressive-right'],
        });

        expect(result.status).toBe('ready');
        expect(result.state.notesByClipId.right).toStrictEqual([
            {
                id: 'ordinary-right',
                pitch: 60,
                startBeat: 0,
                duration: 2,
                velocity: 80,
                probability: 100,
            },
            {
                id: 'expressive-right',
                pitch: 64,
                startBeat: 0,
                duration: 3,
                velocity: 81,
                probability: 0,
                pressure: 0,
                slide: 0,
                pitchBend: 0,
                pitchBendRangeSemitones: 0,
                channel: 0,
                articulation: 'legato',
            },
        ]);
        const ordinaryRight = result.state.notesByClipId.right?.[0];
        for (const key of [
            'pressure',
            'slide',
            'pitchBend',
            'pitchBendRangeSemitones',
            'channel',
            'articulation',
        ] as const) {
            expect(Object.hasOwn(ordinaryRight ?? {}, key)).toBe(false);
        }
    });

    it('keeps the recorded loop pass on a duplicate', () => {
        const prepared = state({
            notesByClipId: {
                source: [
                    { id: 'recorded', pitch: 60, startBeat: 1, duration: 1, velocity: 100, recordingPassIndex: 1 },
                ],
                target: [],
            },
        });

        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ type: 'copy-notes', sourceClipId: 'source', targetClipId: 'target' }],
            targetNoteIds: ['recorded-copy'],
        });

        expect(result.state.notesByClipId.target).toStrictEqual([
            {
                id: 'recorded-copy',
                pitch: 60,
                startBeat: 1,
                duration: 1,
                velocity: 100,
                probability: 100,
                recordingPassIndex: 1,
            },
        ]);
    });

    it('keeps loop pass 0 on a duplicate, the first take being falsy', () => {
        const prepared = state({
            notesByClipId: {
                source: [{ id: 'first', pitch: 60, startBeat: 1, duration: 1, velocity: 100, recordingPassIndex: 0 }],
                target: [],
            },
        });

        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ type: 'copy-notes', sourceClipId: 'source', targetClipId: 'target' }],
            targetNoteIds: ['first-copy'],
        });

        expect(result.state.notesByClipId.target?.[0]).toMatchObject({ recordingPassIndex: 0 });
    });

    it('leaves a duplicate without a pass index when the source note has none', () => {
        const prepared = state({
            notesByClipId: {
                source: [{ id: 'manual', pitch: 60, startBeat: 1, duration: 1, velocity: 100 }],
                target: [],
            },
        });

        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ type: 'copy-notes', sourceClipId: 'source', targetClipId: 'target' }],
            targetNoteIds: ['manual-copy'],
        });

        expect(result.state.notesByClipId.target).toStrictEqual([
            { id: 'manual-copy', pitch: 60, startBeat: 1, duration: 1, velocity: 100, probability: 100 },
        ]);
    });

    it('duplicates notes with their CC and pitch bend lanes, appending after what the target holds', () => {
        const sourceNote = {
            id: 'source-note',
            pitch: 200.4,
            startBeat: 1,
            duration: 0,
            velocity: 200.2,
            probability: 45,
            pressure: 0.5,
            channel: 12,
        };
        const sourceCc = { id: 'source-cc', controller: 1, value: 2, beat: 1, channel: 1 };
        const sourcePitchBend = { id: 'source-pb', value: 2400, beat: 1, channel: 1 };
        const existingTarget = { id: 'existing', pitch: 40, startBeat: 0, duration: 1, velocity: 50 };
        const prepared = state({
            notesByClipId: { source: [sourceNote], target: [existingTarget] },
            ccByClipId: { source: [sourceCc] },
            pitchBendByClipId: { source: [sourcePitchBend] },
        });

        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ type: 'copy-notes', sourceClipId: 'source', targetClipId: 'target' }],
            targetNoteIds: ['note-copy'],
        });

        expect(result.status).toBe('ready');
        expect(result.state.notesByClipId.target).toEqual([
            existingTarget,
            {
                id: 'note-copy',
                pitch: 127,
                startBeat: 1,
                duration: 0.0625,
                velocity: 127,
                probability: 45,
                pressure: 0.5,
                channel: 12,
            },
        ]);
        expect(result.state.ccByClipId).toEqual({
            source: [sourceCc],
            target: [{ ...sourceCc, id: 'cc-dup:target:0' }],
        });
        expect(result.state.pitchBendByClipId).toEqual({
            source: [sourcePitchBend],
            target: [{ ...sourcePitchBend, id: 'pb-dup:target:0' }],
        });
    });

    it('keeps a note’s recorded expression on its duplicate', () => {
        const sourceNote = {
            id: 'source-note',
            pitch: 60,
            startBeat: 1,
            duration: 1,
            velocity: 100,
            expression: { pressure: [{ offsetBeats: 0.2, value: 40 }] },
        };
        const prepared = state({
            notesByClipId: { source: [sourceNote], target: [] },
        });

        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ type: 'copy-notes', sourceClipId: 'source', targetClipId: 'target' }],
            targetNoteIds: ['note-copy'],
        });

        expect(result.state.notesByClipId.target?.[0]?.expression).toEqual(sourceNote.expression);
    });

    it('preserves discard-window cases and source ordering', () => {
        const prepared = state({
            notesByClipId: {
                source: [
                    { id: 'left', pitch: 60, startBeat: 0, duration: 1, velocity: 80 },
                    { id: 'span', pitch: 62, startBeat: 1, duration: 8, velocity: 81 },
                    { id: 'inside', pitch: 64, startBeat: 4, duration: 1, velocity: 82 },
                    { id: 'right', pitch: 65, startBeat: 8, duration: 1, velocity: 83 },
                ],
            },
        });

        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [
                {
                    type: 'split-notes',
                    sourceClipId: 'source',
                    targetClipId: 'right-clip',
                    splitBeat: 7,
                    discardBeforeBeat: 3,
                },
            ],
            targetNoteIds: ['note-span-right'],
        });

        expect(result.state.notesByClipId.source?.map((note) => note.id)).toEqual(['left', 'span']);
        expect(result.state.notesByClipId['right-clip']?.map((note) => note.id)).toEqual(['note-span-right', 'right']);
        expect(result.state.notesByClipId['right-clip']?.[1]?.startBeat).toBe(1);
    });

    it('rejects missing, extra, duplicate, colliding, and overflowing identity or beat input', () => {
        const prepared = state({
            notesByClipId: {
                source: [{ id: 'existing', pitch: 60, startBeat: Number.MAX_VALUE, duration: 1, velocity: 90 }],
            },
        });
        const copy = [{ type: 'copy-notes' as const, sourceClipId: 'source', targetClipId: 'target' }];

        expect(transformMidiGlobalTimeState({ state: prepared, commands: copy, targetNoteIds: [] }).status).toBe(
            'rejected'
        );
        expect(
            transformMidiGlobalTimeState({ state: prepared, commands: copy, targetNoteIds: ['existing'] }).status
        ).toBe('rejected');
        expect(
            transformMidiGlobalTimeState({ state: prepared, commands: copy, targetNoteIds: ['new', 'extra'] }).status
        ).toBe('rejected');
        const twoNotes = state({
            notesByClipId: {
                source: [
                    { id: 'first', pitch: 60, startBeat: 0, duration: 1, velocity: 90 },
                    { id: 'second', pitch: 62, startBeat: 1, duration: 1, velocity: 90 },
                ],
            },
        });
        expect(
            transformMidiGlobalTimeState({
                state: twoNotes,
                commands: copy,
                targetNoteIds: ['duplicate', 'duplicate'],
            }).status
        ).toBe('rejected');
        const overflowingSplitState = state({
            notesByClipId: {
                source: [
                    {
                        id: 'overflowing',
                        pitch: 60,
                        startBeat: Number.MAX_VALUE,
                        duration: Number.MAX_VALUE,
                        velocity: 90,
                    },
                ],
            },
        });
        expect(
            transformMidiGlobalTimeState({
                state: prepared,
                commands: [{ type: 'shift', atBeat: 1, beatDelta: Number.MAX_VALUE, clips: [straddler] }],
                targetNoteIds: [],
            }).status
        ).toBe('rejected');
        expect(
            transformMidiGlobalTimeState({
                state: overflowingSplitState,
                commands: [
                    {
                        type: 'split-notes',
                        sourceClipId: 'source',
                        targetClipId: 'target',
                        splitBeat: 1,
                    },
                ],
            }).status
        ).toBe('rejected');
    });
});

describe('transformMidiGlobalTimeState shift edge cases', () => {
    it('rejects a shift with a non-finite atBeat (NaN) without touching state', () => {
        const prepared = state({
            notesByClipId: { source: [{ id: 'n1', pitch: 60, startBeat: 4, duration: 1, velocity: 90 }] },
        });
        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ type: 'shift', atBeat: Number.NaN, beatDelta: 2, clips: [straddler] }],
            targetNoteIds: [],
        });
        expect(result.status).toBe('rejected');
        expect(result.state).toBe(prepared);
    });

    it('rejects a shift with a non-finite beatDelta (Infinity)', () => {
        const prepared = state({
            notesByClipId: { source: [{ id: 'n1', pitch: 60, startBeat: 4, duration: 1, velocity: 90 }] },
        });
        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ type: 'shift', atBeat: 4, beatDelta: Number.POSITIVE_INFINITY, clips: [straddler] }],
            targetNoteIds: [],
        });
        expect(result.status).toBe('rejected');
    });

    it('treats a zero-beat-delta shift as a no-op ready result', () => {
        const prepared = state({
            notesByClipId: { source: [{ id: 'n1', pitch: 60, startBeat: 4, duration: 1, velocity: 90 }] },
        });
        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ type: 'shift', atBeat: 4, beatDelta: 0, clips: [straddler] }],
            targetNoteIds: [],
        });
        expect(result.status).toBe('ready');
        expect(result.hasChanges).toBe(false);
        expect(result.state).toBe(prepared);
    });

    it('rejects when CC events overflow on shift even if notes are fine', () => {
        const prepared = state({
            notesByClipId: { source: [{ id: 'n1', pitch: 60, startBeat: 4, duration: 1, velocity: 90 }] },
            ccByClipId: { source: [{ id: 'cc', controller: 1, value: 64, beat: Number.MAX_VALUE, channel: 1 }] },
        });
        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ type: 'shift', atBeat: 4, beatDelta: Number.MAX_VALUE, clips: [straddler] }],
            targetNoteIds: [],
        });
        expect(result.status).toBe('rejected');
    });

    it('rejects when pitch-bend events overflow on shift even if notes and CC are fine', () => {
        const prepared = state({
            notesByClipId: { source: [{ id: 'n1', pitch: 60, startBeat: 4, duration: 1, velocity: 90 }] },
            ccByClipId: { source: [{ id: 'cc', controller: 1, value: 64, beat: 5, channel: 1 }] },
            pitchBendByClipId: { source: [{ id: 'pb', value: 4096, beat: Number.MAX_VALUE, channel: 1 }] },
        });
        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ type: 'shift', atBeat: 4, beatDelta: Number.MAX_VALUE, clips: [straddler] }],
            targetNoteIds: [],
        });
        expect(result.status).toBe('rejected');
    });

    it('reports no changes when all shifted events fall below the clip media window', () => {
        // atBeat=8 sits past the clip end (12)? No — clip is 0..12, atBeat 8 is inside.
        // Use atBeat beyond clip endBeat so the clip is skipped entirely -> no changes.
        const prepared = state({
            notesByClipId: { source: [{ id: 'n1', pitch: 60, startBeat: 4, duration: 1, velocity: 90 }] },
        });
        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ type: 'shift', atBeat: 20, beatDelta: 2, clips: [straddler] }],
            targetNoteIds: [],
        });
        expect(result.status).toBe('ready');
        expect(result.hasChanges).toBe(false);
        expect(result.state).toBe(prepared);
    });

    it('skips ineligible and out-of-window clips while still shifting eligible ones', () => {
        const eligibleClip = straddler;
        const ineligibleClip = { ...straddler, clipId: 'ineligible', eligible: false };
        const outsideClip = { ...straddler, clipId: 'outside', startBeat: 20, endBeat: 30 };
        const prepared = state({
            notesByClipId: {
                source: [{ id: 'shift-me', pitch: 60, startBeat: 5, duration: 1, velocity: 90 }],
                ineligible: [{ id: 'skip-me', pitch: 60, startBeat: 5, duration: 1, velocity: 90 }],
                outside: [{ id: 'skip-too', pitch: 60, startBeat: 25, duration: 1, velocity: 90 }],
            },
        });
        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ type: 'shift', atBeat: 4, beatDelta: 2, clips: [eligibleClip, ineligibleClip, outsideClip] }],
            targetNoteIds: [],
        });
        expect(result.status).toBe('ready');
        expect(result.state.notesByClipId.source?.[0]?.startBeat).toBe(7);
        expect(result.state.notesByClipId.ineligible?.[0]?.startBeat).toBe(5);
        expect(result.state.notesByClipId.outside?.[0]?.startBeat).toBe(25);
    });

    it('reports changes=false for an eligible clip whose events all fall below the media window', () => {
        // atBeat=4, clip 0..12 -> windowStartMedia = 4 - 0 + 0 = 4. A note at beat 2 (<4)
        // is below the window and skipped, so the per-array result carries no changes.
        const prepared = state({
            notesByClipId: { source: [{ id: 'below', pitch: 60, startBeat: 2, duration: 1, velocity: 90 }] },
        });
        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ type: 'shift', atBeat: 4, beatDelta: 2, clips: [straddler] }],
            targetNoteIds: [],
        });
        expect(result.status).toBe('ready');
        expect(result.hasChanges).toBe(false);
        expect(result.state).toBe(prepared);
    });

    it('shifts events across two eligible clips, copying the map only once for the first change', () => {
        const prepared = state({
            notesByClipId: {
                a: [{ id: 'a1', pitch: 60, startBeat: 5, duration: 1, velocity: 90 }],
                b: [{ id: 'b1', pitch: 62, startBeat: 5, duration: 1, velocity: 90 }],
            },
        });
        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [
                {
                    type: 'shift',
                    atBeat: 4,
                    beatDelta: 2,
                    clips: [
                        { clipId: 'a', eligible: true, startBeat: 0, endBeat: 12, midiOffsetBeats: 0 },
                        { clipId: 'b', eligible: true, startBeat: 0, endBeat: 12, midiOffsetBeats: 0 },
                    ],
                },
            ],
            targetNoteIds: [],
        });
        expect(result.status).toBe('ready');
        expect(result.hasChanges).toBe(true);
        expect(result.state.notesByClipId.a?.[0]?.startBeat).toBe(7);
        expect(result.state.notesByClipId.b?.[0]?.startBeat).toBe(7);
    });

    it('skips clips that carry an empty events array', () => {
        const prepared = state({
            notesByClipId: {
                empty: [],
                source: [{ id: 'shift-me', pitch: 60, startBeat: 5, duration: 1, velocity: 90 }],
            },
        });
        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [
                { type: 'shift', atBeat: 4, beatDelta: 2, clips: [straddler, { ...straddler, clipId: 'empty' }] },
            ],
            targetNoteIds: [],
        });
        expect(result.status).toBe('ready');
        expect(result.state.notesByClipId.empty).toEqual([]);
        expect(result.state.notesByClipId.source?.[0]?.startBeat).toBe(7);
    });
});

describe('transformMidiGlobalTimeState split edge cases', () => {
    it('rejects a split with a non-finite splitBeat', () => {
        const prepared = state({
            notesByClipId: { source: [{ id: 'n1', pitch: 60, startBeat: 2, duration: 4, velocity: 90 }] },
        });
        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ type: 'split-notes', sourceClipId: 'source', targetClipId: 'right', splitBeat: Number.NaN }],
            targetNoteIds: [],
        });
        expect(result.status).toBe('rejected');
    });

    it('rejects a split with a non-finite discardBeforeBeat', () => {
        const prepared = state({
            notesByClipId: { source: [{ id: 'n1', pitch: 60, startBeat: 2, duration: 4, velocity: 90 }] },
        });
        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [
                {
                    type: 'split-notes',
                    sourceClipId: 'source',
                    targetClipId: 'right',
                    splitBeat: 4,
                    discardBeforeBeat: Number.POSITIVE_INFINITY,
                },
            ],
            targetNoteIds: [],
        });
        expect(result.status).toBe('rejected');
    });

    it('is a no-op when the source clip has no notes', () => {
        const prepared = state({ notesByClipId: { source: [] } });
        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ type: 'split-notes', sourceClipId: 'source', targetClipId: 'right', splitBeat: 4 }],
            targetNoteIds: [],
        });
        expect(result.status).toBe('ready');
        expect(result.hasChanges).toBe(false);
        expect(result.state).toBe(prepared);
    });

    it('splits without a discard window: left keeps pre-split, right rebases post-split, straddler splits', () => {
        const prepared = state({
            notesByClipId: {
                source: [
                    { id: 'before', pitch: 60, startBeat: 0, duration: 2, velocity: 90 },
                    { id: 'straddle', pitch: 62, startBeat: 2, duration: 4, velocity: 90 },
                    { id: 'after', pitch: 64, startBeat: 7, duration: 1, velocity: 90 },
                ],
            },
        });
        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ type: 'split-notes', sourceClipId: 'source', targetClipId: 'right', splitBeat: 4 }],
            targetNoteIds: ['straddle-right'],
        });
        expect(result.status).toBe('ready');
        expect(result.state.notesByClipId.source?.map((n) => n.id)).toEqual(['before', 'straddle']);
        expect(result.state.notesByClipId.source?.[1]?.duration).toBe(2);
        expect(result.state.notesByClipId.right).toStrictEqual([
            {
                id: 'straddle-right',
                pitch: 62,
                startBeat: 0,
                duration: 2,
                velocity: 90,
                probability: 100,
            },
            { id: 'after', pitch: 64, startBeat: 3, duration: 1, velocity: 90 },
        ]);
    });

    it('carries a drawn bend and a later recorded wheel of one channel onto the right clip, in recorded order', () => {
        // The drawn row was added after the take, so it follows the recorded one in the list though it sits
        // earlier. A channel-1 note hears only the drawn (unscoped) row and a channel-0 note the later wheel, so
        // the right clip keeps both, the earlier one first.
        const recorded = { id: 'wheel', value: 8191, beat: 2, channel: 0, channelScoped: true };
        const drawn = { id: 'drawn', value: 4096, beat: 1, channel: 0 };
        const prepared = state({ pitchBendByClipId: { source: [recorded, drawn] } });

        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ type: 'split-notes', sourceClipId: 'source', targetClipId: 'right', splitBeat: 4 }],
            targetNoteIds: [],
        });

        expect(result.status).toBe('ready');
        expect(result.state.pitchBendByClipId.right).toStrictEqual([
            { ...drawn, id: 'pb-split:right:1', beat: 0 },
            { ...recorded, id: 'pb-split:right:0', beat: 0 },
        ]);
    });

    it('carries same-beat rows of one channel onto the right clip in their source order', () => {
        // An MPE switch-off writes a centred unscoped row and the channel's scoped wheel in one call, on one beat,
        // and the later of them in the list is the one in force for the channel's notes. The earlier scoped wheel
        // put the scoped lane first, which must not reorder the two on the right clip.
        const s1 = { id: 's1', value: 1000, beat: 1, channel: 0, channelScoped: true };
        const u1 = { id: 'u1', value: 2000, beat: 3, channel: 0 };
        const u2 = { id: 'u2', value: 0, beat: 5, channel: 0 };
        const s2 = { id: 's2', value: 1000, beat: 5, channel: 0, channelScoped: true };
        const prepared = state({ pitchBendByClipId: { source: [s1, u1, u2, s2] } });

        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ type: 'split-notes', sourceClipId: 'source', targetClipId: 'right', splitBeat: 6 }],
            targetNoteIds: [],
        });

        expect(result.status).toBe('ready');
        expect(result.state.pitchBendByClipId.right).toStrictEqual([
            { ...u2, id: 'pb-split:right:2', beat: 0 },
            { ...s2, id: 'pb-split:right:3', beat: 0 },
        ]);
    });

    it('rejects when a note end overflows to non-finite during a discard-window split', () => {
        const prepared = state({
            notesByClipId: {
                source: [
                    {
                        id: 'overflow',
                        pitch: 60,
                        startBeat: Number.MAX_VALUE,
                        duration: Number.MAX_VALUE,
                        velocity: 90,
                    },
                ],
            },
        });
        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [
                {
                    type: 'split-notes',
                    sourceClipId: 'source',
                    targetClipId: 'right',
                    splitBeat: 4,
                    discardBeforeBeat: 2,
                },
            ],
            targetNoteIds: ['overflow-right'],
        });
        expect(result.status).toBe('rejected');
    });

    it('plans a deterministic id during a discard-window straddle split when no ids are supplied', () => {
        const prepared = state({
            notesByClipId: {
                source: [{ id: 'span', pitch: 62, startBeat: 1, duration: 8, velocity: 90 }],
            },
        });
        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [
                {
                    type: 'split-notes',
                    sourceClipId: 'source',
                    targetClipId: 'right',
                    splitBeat: 7,
                    discardBeforeBeat: 3,
                },
            ],
        });
        expect(result.status).toBe('ready');
        expect(result.identityRequests).toHaveLength(1);
        expect(result.state.notesByClipId.right?.[0]?.id).toBe('planned-midi-note-0');
    });

    it('in the discard window, a note ending between discard and split stays left-only (no right half)', () => {
        const prepared = state({
            notesByClipId: {
                source: [{ id: 'mid', pitch: 60, startBeat: 1, duration: 3, velocity: 90 }], // end=4, discard=2, split=7
            },
        });
        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [
                {
                    type: 'split-notes',
                    sourceClipId: 'source',
                    targetClipId: 'right',
                    splitBeat: 7,
                    discardBeforeBeat: 2,
                },
            ],
            targetNoteIds: [],
        });
        expect(result.status).toBe('ready');
        expect(result.state.notesByClipId.source).toEqual([expect.objectContaining({ id: 'mid', duration: 1 })]);
        expect(result.state.notesByClipId.right).toEqual([]);
    });

    it('in the discard window, a note starting at or after splitBeat is rebased into the right clip', () => {
        const prepared = state({
            notesByClipId: {
                source: [{ id: 'post', pitch: 60, startBeat: 8, duration: 2, velocity: 90 }],
            },
        });
        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [
                {
                    type: 'split-notes',
                    sourceClipId: 'source',
                    targetClipId: 'right',
                    splitBeat: 7,
                    discardBeforeBeat: 2,
                },
            ],
            targetNoteIds: [],
        });
        expect(result.status).toBe('ready');
        expect(result.state.notesByClipId.source).toEqual([]);
        expect(result.state.notesByClipId.right).toEqual([expect.objectContaining({ id: 'post', startBeat: 1 })]);
    });

    it('rejects a discard-window straddle split when the supplied target id collides', () => {
        const prepared = state({
            notesByClipId: {
                source: [
                    { id: 'existing', pitch: 60, startBeat: 0, duration: 1, velocity: 90 },
                    { id: 'span', pitch: 62, startBeat: 1, duration: 8, velocity: 90 },
                ],
            },
        });
        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [
                {
                    type: 'split-notes',
                    sourceClipId: 'source',
                    targetClipId: 'right',
                    splitBeat: 7,
                    discardBeforeBeat: 3,
                },
            ],
            targetNoteIds: ['existing'],
        });
        expect(result.status).toBe('rejected');
    });
});

describe('transformMidiGlobalTimeState retained comp windows (#5213)', () => {
    // A comped Delete Time hands the split both boundary windows and the played
    // media windows. When a played window reaches into the keep zone (an
    // offset-0 take, or a gap continuing the clip's own media), the retention
    // branch and the stored-position chain both matched the same rows and
    // Delete Time stored one note as two identical entries; each stored copy
    // per note id must stay at one while the right-fragment rebase still runs.
    const command = {
        type: 'split-notes' as const,
        sourceClipId: 'source',
        targetClipId: 'right',
        splitBeat: 4,
        discardBeforeBeat: 2,
    };

    function storedCopiesById(notes: readonly { id: string }[]): Map<string, number> {
        const copies = new Map<string, number>();
        for (const note of notes) {
            copies.set(note.id, (copies.get(note.id) ?? 0) + 1);
        }
        return copies;
    }

    it('stores an offset-0 take note the keep zone plays exactly once', () => {
        const prepared = state({
            notesByClipId: {
                source: [
                    { id: 'kept-early', pitch: 60, startBeat: 0.5, duration: 0.5, velocity: 100 },
                    { id: 'kept-late', pitch: 60, startBeat: 1.5, duration: 0.5, velocity: 100 },
                    { id: 'after-cut', pitch: 62, startBeat: 8.5, duration: 0.5, velocity: 100 },
                ],
            },
        });

        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ ...command, retainOnSourceWindows: [{ start: 0, end: 2 }] }],
            targetNoteIds: [],
        });

        expect(result.status).toBe('ready');
        const leftNotes = result.state.notesByClipId.source ?? [];
        expect(leftNotes.map((note) => note.id)).toEqual(['kept-early', 'kept-late']);
        expect([...storedCopiesById(leftNotes).values()]).toEqual([1, 1]);
        // The retained rows are the whole stored notes, unchanged.
        expect(leftNotes[0]).toBe(prepared.notesByClipId.source?.[0]);
        expect(leftNotes[1]).toBe(prepared.notesByClipId.source?.[1]);
        // The right-fragment distribution still runs beside the retained copy.
        expect(result.state.notesByClipId.right).toStrictEqual([
            { id: 'after-cut', pitch: 62, startBeat: 4.5, duration: 0.5, velocity: 100 },
        ]);
    });

    it('stores a gap-shape straddler once on the left while its rebased right copy still mints', () => {
        const straddler = { id: 'straddler', pitch: 64, startBeat: 1, duration: 4, velocity: 100 };
        const prepared = state({
            notesByClipId: {
                source: [straddler, { id: 'kept', pitch: 60, startBeat: 0.5, duration: 0.5, velocity: 100 }],
            },
        });

        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ ...command, retainOnSourceWindows: [{ start: 0, end: 2 }] }],
            targetNoteIds: ['straddler-right'],
        });

        expect(result.status).toBe('ready');
        const leftNotes = result.state.notesByClipId.source ?? [];
        // The straddler stays whole (its left slice would duplicate it), the
        // kept note is not re-pushed by the left-keep clause.
        expect(leftNotes.map((note) => note.id)).toEqual(['straddler', 'kept']);
        expect([...storedCopiesById(leftNotes).values()]).toEqual([1, 1]);
        expect(leftNotes[0]).toBe(straddler);
        // The right fragment still receives its rebased copy under a minted id.
        expect(result.state.notesByClipId.right?.map((note) => [note.id, note.startBeat, note.duration])).toEqual([
            ['straddler-right', 0, 1],
        ]);
    });

    it('retains a comp-window controller event on the source beside its rebased right copy', () => {
        const keptCc = { id: 'cc-kept', controller: 64, value: 32, beat: 1, channel: 0 };
        const windowCc = { id: 'cc-window', controller: 64, value: 40, beat: 5, channel: 0 };
        const afterCc = { id: 'cc-after', controller: 11, value: 48, beat: 9, channel: 0 };
        const prepared = state({
            ccByClipId: { source: [keptCc, windowCc, afterCc] },
        });

        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ ...command, retainOnSourceWindows: [{ start: 4.5, end: 6 }] }],
            targetNoteIds: [],
        });

        expect(result.status).toBe('ready');
        const leftEvents = result.state.ccByClipId.source ?? [];
        // The kept-range row survives as before; the comp-window row stays whole in
        // its own coordinates instead of living only as the rebased right copy.
        expect(leftEvents).toEqual([keptCc, windowCc]);
        expect(leftEvents[1]).toBe(windowCc);
        // The right clip still receives the rebased copies, and the lane in force at
        // the cut carries onto the origin because no moved row lands at beat 0.
        expect(result.state.ccByClipId.right).toStrictEqual([
            { ...keptCc, id: 'cc-split:right:0', beat: 0 },
            { ...windowCc, id: 'cc-split:right:1', beat: 1 },
            { ...afterCc, id: 'cc-split:right:2', beat: 5 },
        ]);
    });

    it('retains a comp-window pitch bend on the source and keeps an out-of-window one distributed', () => {
        const windowBend = { id: 'pb-window', value: 0.5, beat: 4.75, channel: 1 };
        const afterBend = { id: 'pb-after', value: -0.5, beat: 8, channel: 1 };
        const prepared = state({ pitchBendByClipId: { source: [windowBend, afterBend] } });

        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ ...command, retainOnSourceWindows: [{ start: 4.5, end: 6 }] }],
            targetNoteIds: [],
        });

        expect(result.status).toBe('ready');
        // Only the in-window bend stays on the source; the one past the window keeps
        // its stored-position distribution, with no lane carried (nothing precedes the cut).
        expect(result.state.pitchBendByClipId.source).toEqual([windowBend]);
        expect(result.state.pitchBendByClipId.right).toStrictEqual([
            { ...windowBend, id: 'pb-split:right:0', beat: 0.75 },
            { ...afterBend, id: 'pb-split:right:1', beat: 4 },
        ]);
    });

    it('pins the window bounds, the keep-zone overlap, and the carried lane of a retained in-force row', () => {
        // The predicate is half-open [start, end) against the windows the resolver
        // plays, and retention shares one exclusive push with the keep-zone clause:
        // a row both retained and under keptEnd is stored once, a row exactly at a
        // window start stays, one exactly at the end goes, and one discarded into
        // the gap between keptEnd and a later window is not resurrected. The
        // retained at-start row is also the lane's value in force at the cut, so
        // the same case pins that retention does not drop the carried-at-origin
        // lane onto the right fragment.
        const keptOverlapCc = { id: 'cc-overlap', controller: 64, value: 32, beat: 1.5, channel: 0 };
        const atEndCc = { id: 'cc-at-end', controller: 64, value: 36, beat: 2.25, channel: 0 };
        const gapCc = { id: 'cc-gap', controller: 64, value: 38, beat: 2.75, channel: 0 };
        const atStartCc = { id: 'cc-at-start', controller: 64, value: 40, beat: 3.25, channel: 0 };
        const afterCc = { id: 'cc-after', controller: 64, value: 48, beat: 9, channel: 0 };
        const prepared = state({
            ccByClipId: { source: [keptOverlapCc, atEndCc, gapCc, atStartCc, afterCc] },
        });

        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [
                {
                    ...command,
                    retainOnSourceWindows: [
                        { start: 1, end: 2.25 },
                        { start: 3.25, end: 3.5 },
                    ],
                },
            ],
            targetNoteIds: [],
        });

        expect(result.status).toBe('ready');
        // Exactly the rows the half-open windows cover, each stored once — the
        // overlap row rides the single shared push, not two.
        expect(result.state.ccByClipId.source).toEqual([keptOverlapCc, atStartCc]);
        expect([...storedCopiesById(result.state.ccByClipId.source ?? []).values()]).toEqual([1, 1]);
        // The retained at-start row is the value in force at the cut, so the right
        // fragment still opens with its held value beside the rebased post-cut row;
        // ids carry each row's source index.
        expect(result.state.ccByClipId.right).toStrictEqual([
            { ...atStartCc, id: 'cc-split:right:3', beat: 0 },
            { ...afterCc, id: 'cc-split:right:4', beat: 5 },
        ]);
    });
});

describe('transformMidiGlobalTimeState copy and removal edge cases', () => {
    it('is a no-op when copying from an empty source clip', () => {
        const prepared = state({ notesByClipId: { source: [], target: [] } });
        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ type: 'copy-notes', sourceClipId: 'source', targetClipId: 'target' }],
            targetNoteIds: [],
        });
        expect(result.status).toBe('ready');
        expect(result.hasChanges).toBe(false);
        expect(result.state).toBe(prepared);
    });

    it('is a no-op when copying from a source clip that is absent from the note map', () => {
        const prepared = state({ notesByClipId: { target: [] } });
        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ type: 'copy-notes', sourceClipId: 'missing', targetClipId: 'target' }],
            targetNoteIds: [],
        });
        expect(result.status).toBe('ready');
        expect(result.hasChanges).toBe(false);
        expect(result.state).toBe(prepared);
    });

    it('preserves slide and pitchBend on a cloned note and defaults an undefined velocity', () => {
        const note = {
            id: 'src',
            pitch: 60,
            startBeat: 1,
            duration: 2,
            slide: 0.5,
            pitchBend: 0.25,
        } as Partial<import('../../models/MidiNote').MidiNote>;
        const prepared = state({
            notesByClipId: { source: [note as never], target: [] },
        });
        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ type: 'copy-notes', sourceClipId: 'source', targetClipId: 'target' }],
            targetNoteIds: ['clone'],
        });
        expect(result.status).toBe('ready');
        const clone = result.state.notesByClipId.target?.[0];
        expect(clone).toMatchObject({ id: 'clone', slide: 0.5, pitchBend: 0.25, velocity: 100, probability: 100 });
    });

    it('clamps an out-of-range pitch and duration when cloning', () => {
        const note = { id: 'src', pitch: 200, startBeat: 1, duration: -5, velocity: 200 };
        const prepared = state({ notesByClipId: { source: [note], target: [] } });
        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ type: 'copy-notes', sourceClipId: 'source', targetClipId: 'target' }],
            targetNoteIds: ['clone'],
        });
        expect(result.state.notesByClipId.target?.[0]).toMatchObject({ pitch: 127, duration: 0.0625, velocity: 127 });
    });

    it('removal is a no-op when none of the clip ids carry any events', () => {
        const prepared = state({
            notesByClipId: { keep: [{ id: 'n1', pitch: 60, startBeat: 0, duration: 1, velocity: 90 }] },
        });
        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ type: 'remove-clips', clipIds: ['nope-a', 'nope-b'] }],
            targetNoteIds: [],
        });
        expect(result.status).toBe('ready');
        expect(result.hasChanges).toBe(false);
        expect(result.state).toBe(prepared);
    });

    it('removal clears matched clip ids across all three event maps', () => {
        const prepared = state({
            notesByClipId: { drop: [{ id: 'n', pitch: 60, startBeat: 0, duration: 1, velocity: 90 }], keep: [] },
            ccByClipId: { drop: [{ id: 'cc', controller: 1, value: 1, beat: 0, channel: 1 }] },
            pitchBendByClipId: { drop: [{ id: 'pb', value: 0, beat: 0, channel: 1 }] },
        });
        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ type: 'remove-clips', clipIds: ['drop'] }],
            targetNoteIds: [],
        });
        expect(result.status).toBe('ready');
        expect(result.hasChanges).toBe(true);
        expect(result.state.notesByClipId).not.toHaveProperty('drop');
        expect(result.state.ccByClipId).not.toHaveProperty('drop');
        expect(result.state.pitchBendByClipId).not.toHaveProperty('drop');
    });
});

describe('transformMidiGlobalTimeState targetNoteId resolution', () => {
    it('rejects when a provided target id collides with an existing note id', () => {
        const prepared = state({
            notesByClipId: {
                source: [{ id: 'src', pitch: 60, startBeat: 0, duration: 1, velocity: 90 }],
                target: [{ id: 'existing', pitch: 50, startBeat: 0, duration: 1, velocity: 80 }],
            },
        });
        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ type: 'copy-notes', sourceClipId: 'source', targetClipId: 'target' }],
            targetNoteIds: ['existing'],
        });
        expect(result.status).toBe('rejected');
    });

    it('rejects when a provided target id is empty/whitespace', () => {
        const prepared = state({
            notesByClipId: { source: [{ id: 'src', pitch: 60, startBeat: 0, duration: 1, velocity: 90 }] },
        });
        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ type: 'copy-notes', sourceClipId: 'source', targetClipId: 'target' }],
            targetNoteIds: ['   '],
        });
        expect(result.status).toBe('rejected');
    });

    it('plans deterministic ids when no targetNoteIds are supplied', () => {
        const prepared = state({
            notesByClipId: { source: [{ id: 'src', pitch: 60, startBeat: 0, duration: 1, velocity: 90 }] },
        });
        const result = transformMidiGlobalTimeState({
            state: prepared,
            commands: [{ type: 'copy-notes', sourceClipId: 'source', targetClipId: 'target' }],
        });
        expect(result.status).toBe('ready');
        expect(result.state.notesByClipId.target?.[0]?.id).toBe('planned-midi-note-0');
    });
});

describe('transformMidiGlobalTimeState split controllers and pitch bends', () => {
    function cc(id: string, beat: number, value: number, controller = 64, channel = 0) {
        return { id, controller, value, beat, channel };
    }

    function pitchBend(id: string, beat: number, value: number, channel: number) {
        return { id, value, beat, channel };
    }

    function split(prepared: MidiStoreState, splitBeat: number, discardBeforeBeat?: number) {
        const command: Extract<MidiGlobalTimeCommand, { type: 'split-notes' }> = {
            type: 'split-notes',
            sourceClipId: 'source',
            targetClipId: 'right',
            splitBeat,
        };
        if (discardBeforeBeat !== undefined) {
            command.discardBeforeBeat = discardBeforeBeat;
        }
        return transformMidiGlobalTimeState({ state: prepared, commands: [command], targetNoteIds: [] });
    }

    it('partitions a sustain lane at the cut and starts the right clip from the pedal state in force', () => {
        const prepared = state({
            notesByClipId: { source: [{ id: 'n', pitch: 60, startBeat: 0, duration: 1, velocity: 90 }] },
            ccByClipId: { source: [cc('a', 1, 127), cc('b', 3, 0), cc('c', 5, 127)] },
        });

        const result = split(prepared, 4);

        expect(result.status).toBe('ready');
        expect(result.hasChanges).toBe(true);
        expect(result.state.ccByClipId.source).toEqual([cc('a', 1, 127), cc('b', 3, 0)]);
        expect(result.state.ccByClipId.right).toEqual([cc('cc-split:right:1', 0, 0), cc('cc-split:right:2', 1, 127)]);
    });

    it('splits the controllers of a clip that holds no notes', () => {
        const prepared = state({ ccByClipId: { source: [cc('a', 1, 127), cc('b', 3, 0), cc('c', 5, 127)] } });

        const result = split(prepared, 4);

        expect(result.status).toBe('ready');
        expect(result.hasChanges).toBe(true);
        expect(result.state.notesByClipId).toBe(prepared.notesByClipId);
        expect(result.state.ccByClipId.source).toEqual([cc('a', 1, 127), cc('b', 3, 0)]);
        expect(result.state.ccByClipId.right).toEqual([cc('cc-split:right:1', 0, 0), cc('cc-split:right:2', 1, 127)]);
    });

    it('carries and rebases each pitch bend channel independently', () => {
        const prepared = state({
            pitchBendByClipId: {
                source: [
                    pitchBend('p0', 1, 1600, 0),
                    pitchBend('p1', 6, 6500, 0),
                    pitchBend('p2', 3, -4096, 1),
                    pitchBend('p3', 7, 800, 1),
                ],
            },
        });

        const result = split(prepared, 4);

        expect(result.state.pitchBendByClipId.source).toEqual([
            pitchBend('p0', 1, 1600, 0),
            pitchBend('p2', 3, -4096, 1),
        ]);
        expect(result.state.pitchBendByClipId.right).toEqual([
            pitchBend('pb-split:right:0', 0, 1600, 0),
            pitchBend('pb-split:right:2', 0, -4096, 1),
            pitchBend('pb-split:right:1', 2, 6500, 0),
            pitchBend('pb-split:right:3', 3, 800, 1),
        ]);
    });

    it('keeps controller lanes on different controllers and channels apart when carrying', () => {
        const prepared = state({
            ccByClipId: {
                source: [cc('mod', 1, 10, 1, 0), cc('pedal', 2, 127, 64, 0), cc('modOtherChannel', 3, 33, 1, 1)],
            },
        });

        const result = split(prepared, 4);

        expect(result.state.ccByClipId.right).toEqual([
            cc('cc-split:right:0', 0, 10, 1, 0),
            cc('cc-split:right:1', 0, 127, 64, 0),
            cc('cc-split:right:2', 0, 33, 1, 1),
        ]);
    });

    it('drops controllers inside the deleted window and carries the value in force at the cut', () => {
        const prepared = state({
            ccByClipId: { source: [cc('a', 1, 10, 1), cc('b', 3, 50, 1), cc('c', 7, 90, 1)] },
        });

        const result = split(prepared, 6, 2);

        expect(result.state.ccByClipId.source).toEqual([cc('a', 1, 10, 1)]);
        expect(result.state.ccByClipId.right).toEqual([
            cc('cc-split:right:1', 0, 50, 1),
            cc('cc-split:right:2', 1, 90, 1),
        ]);
    });

    it('moves an event exactly at the cut to the right clip origin without a second carried event', () => {
        const prepared = state({ ccByClipId: { source: [cc('a', 2, 10), cc('b', 4, 99), cc('other', 1, 5, 1)] } });

        const result = split(prepared, 4);

        expect(result.state.ccByClipId.source).toEqual([cc('a', 2, 10), cc('other', 1, 5, 1)]);
        expect(result.state.ccByClipId.right).toEqual([cc('cc-split:right:2', 0, 5, 1), cc('cc-split:right:1', 0, 99)]);
    });

    it('produces the same right clip event ids every time the command is applied to the same state', () => {
        const prepared = state({
            ccByClipId: { source: [cc('a', 1, 127), cc('b', 3, 0), cc('c', 5, 127)] },
            pitchBendByClipId: { source: [pitchBend('p0', 1, 1600, 0), pitchBend('p1', 6, 6500, 0)] },
        });

        const first = split(prepared, 4);
        const second = split(prepared, 4);

        expect(second.state.ccByClipId.right?.map((event) => event.id)).toEqual(
            first.state.ccByClipId.right?.map((event) => event.id)
        );
        expect(second.state.pitchBendByClipId.right?.map((event) => event.id)).toEqual(
            first.state.pitchBendByClipId.right?.map((event) => event.id)
        );
        expect(first.state.ccByClipId.right).toHaveLength(2);
        expect(first.state.pitchBendByClipId.right).toHaveLength(2);
    });

    it('rejects a split whose controller beat is not finite', () => {
        const prepared = state({ ccByClipId: { source: [cc('a', Number.NaN, 127)] } });

        expect(split(prepared, 4).status).toBe('rejected');
    });

    it('starts the right clip from the last value when every controller event precedes the cut', () => {
        const prepared = state({ ccByClipId: { source: [cc('a', 1, 10), cc('b', 2, 20)] } });

        const result = split(prepared, 4);

        expect(result.state.ccByClipId.source).toEqual([cc('a', 1, 10), cc('b', 2, 20)]);
        expect(result.state.ccByClipId.right).toEqual([cc('cc-split:right:1', 0, 20)]);
    });

    it('carries the later row of two controller events on the same beat as the value in force at the cut', () => {
        const prepared = state({ ccByClipId: { source: [cc('up', 2, 0), cc('down', 2, 127)] } });

        const result = split(prepared, 4);

        expect(result.state.ccByClipId.right).toEqual([cc('cc-split:right:1', 0, 127)]);
    });

    it('carries the latest-beat controller value when the source rows are not in beat order', () => {
        const prepared = state({ ccByClipId: { source: [cc('late', 3, 0), cc('early', 1, 127)] } });

        const result = split(prepared, 4);

        expect(result.state.ccByClipId.source).toEqual([cc('late', 3, 0), cc('early', 1, 127)]);
        expect(result.state.ccByClipId.right).toEqual([cc('cc-split:right:0', 0, 0)]);
    });

    it('carries the latest-beat pitch bend of each channel when the source rows are not in beat order', () => {
        const prepared = state({
            pitchBendByClipId: {
                source: [
                    pitchBend('late', 3, 4900, 0),
                    pitchBend('early', 1, 2400, 0),
                    pitchBend('other', 2, -3200, 1),
                ],
            },
        });

        const result = split(prepared, 4);

        // The carried rows keep the order they were recorded in, so the latest of them stays the last.
        expect(result.state.pitchBendByClipId.right).toEqual([
            pitchBend('pb-split:right:2', 0, -3200, 1),
            pitchBend('pb-split:right:0', 0, 4900, 0),
        ]);
    });

    describe('the bend range a registered parameter declared before the cut', () => {
        const RPN_MSB = 101;
        const RPN_LSB = 100;
        const DATA_MSB = 6;
        const DATA_LSB = 38;

        /** RPN 0 = `semitones`, then the Null RPN a controller sends after a data entry, one row per beat from `beat`. */
        function nullTerminatedRange(beat: number, semitones: number, channel = 0, idPrefix = 'range') {
            return [
                cc(`${idPrefix}-msb`, beat, 0, RPN_MSB, channel),
                cc(`${idPrefix}-lsb`, beat + 0.25, 0, RPN_LSB, channel),
                cc(`${idPrefix}-data-msb`, beat + 0.5, semitones, DATA_MSB, channel),
                cc(`${idPrefix}-data-lsb`, beat + 0.75, 0, DATA_LSB, channel),
                cc(`${idPrefix}-null-msb`, beat + 1, 127, RPN_MSB, channel),
                cc(`${idPrefix}-null-lsb`, beat + 1.25, 127, RPN_LSB, channel),
            ];
        }

        function declared(rows: readonly { controller: number; value: number }[]) {
            return rows.map((row) => [row.controller, row.value]);
        }

        it('declares the range a Null RPN closed as one ordered declaration, not the last value of each lane', () => {
            const prepared = state({ ccByClipId: { source: nullTerminatedRange(1, 12) } });

            const result = split(prepared, 4);

            // The lane-by-lane carry sent [[101,127],[100,127],[6,12],[38,0]]: the Null RPN selected first, so the
            // data entry that followed it addressed no parameter.
            expect(declared(result.state.ccByClipId.right ?? [])).toEqual([
                [RPN_MSB, 0],
                [RPN_LSB, 0],
                [DATA_MSB, 12],
                [DATA_LSB, 0],
                [RPN_MSB, 127],
                [RPN_LSB, 127],
            ]);
            expect(result.state.ccByClipId.right?.every((row) => row.beat === 0 && row.channel === 0)).toBe(true);
            expect(result.state.ccByClipId.source).toEqual(nullTerminatedRange(1, 12));
        });

        it('reads the messages in beat order, whatever order the rows are stored in', () => {
            const prepared = state({ ccByClipId: { source: nullTerminatedRange(1, 12).toReversed() } });

            const result = split(prepared, 4);

            expect(declared(result.state.ccByClipId.right ?? [])).toEqual([
                [RPN_MSB, 0],
                [RPN_LSB, 0],
                [DATA_MSB, 12],
                [DATA_LSB, 0],
                [RPN_MSB, 127],
                [RPN_LSB, 127],
            ]);
        });

        it('declares a range that is still selected without closing it', () => {
            const prepared = state({ ccByClipId: { source: nullTerminatedRange(1, 12).slice(0, 4) } });

            const result = split(prepared, 4);

            expect(declared(result.state.ccByClipId.right ?? [])).toEqual([
                [RPN_MSB, 0],
                [RPN_LSB, 0],
                [DATA_MSB, 12],
                [DATA_LSB, 0],
            ]);
        });

        it('declares the range of every channel on its own channel', () => {
            const prepared = state({
                ccByClipId: {
                    source: [
                        ...nullTerminatedRange(0, 12, 0, 'low'),
                        ...nullTerminatedRange(0.1, 24, 3, 'high').slice(0, 4),
                    ],
                },
            });

            const right = split(prepared, 4).state.ccByClipId.right ?? [];

            expect(declared(right.filter((row) => row.channel === 0))).toEqual([
                [RPN_MSB, 0],
                [RPN_LSB, 0],
                [DATA_MSB, 12],
                [DATA_LSB, 0],
                [RPN_MSB, 127],
                [RPN_LSB, 127],
            ]);
            expect(declared(right.filter((row) => row.channel === 3))).toEqual([
                [RPN_MSB, 0],
                [RPN_LSB, 0],
                [DATA_MSB, 24],
                [DATA_LSB, 0],
            ]);
        });

        it('declares a range set inside the window a split discards, which the right clip keeps playing under', () => {
            const prepared = state({ ccByClipId: { source: nullTerminatedRange(3, 12) } });

            const result = split(prepared, 6, 2);

            expect(result.state.ccByClipId.source).toEqual([]);
            expect(declared(result.state.ccByClipId.right ?? [])).toEqual([
                [RPN_MSB, 0],
                [RPN_LSB, 0],
                [DATA_MSB, 12],
                [DATA_LSB, 0],
                [RPN_MSB, 127],
                [RPN_LSB, 127],
            ]);
        });

        it('keeps the order of the declaration ahead of a message the source sends on the cut itself', () => {
            const prepared = state({
                ccByClipId: { source: [...nullTerminatedRange(1, 12), cc('on-the-cut', 4, 0, RPN_MSB)] },
            });

            const right = split(prepared, 4).state.ccByClipId.right ?? [];

            expect(declared(right)).toEqual([
                [RPN_MSB, 0],
                [RPN_LSB, 0],
                [DATA_MSB, 12],
                [DATA_LSB, 0],
                [RPN_MSB, 127],
                [RPN_LSB, 127],
                [RPN_MSB, 0],
            ]);
            expect(right.at(-1)).toEqual(cc('cc-split:right:6', 0, 0, RPN_MSB));
        });

        it('moves the messages after the cut onto the right clip in their order, with no declaration of their own', () => {
            const prepared = state({ ccByClipId: { source: nullTerminatedRange(5, 12) } });

            const right = split(prepared, 4).state.ccByClipId.right ?? [];

            expect(right.map((row) => [row.controller, row.value, row.beat])).toEqual([
                [RPN_MSB, 0, 1],
                [RPN_LSB, 0, 1.25],
                [DATA_MSB, 12, 1.5],
                [DATA_LSB, 0, 1.75],
                [RPN_MSB, 127, 2],
                [RPN_LSB, 127, 2.25],
            ]);
        });

        it('declares nothing for rows that only wrote a Data Entry no parameter was selected for', () => {
            const prepared = state({ ccByClipId: { source: [cc('data', 1, 12, DATA_MSB)] } });

            const result = split(prepared, 4);

            expect(result.state.ccByClipId.right).toBeUndefined();
        });

        it('still carries the lanes beside the registered-parameter state by their last value', () => {
            const prepared = state({
                ccByClipId: { source: [cc('pedal', 0.5, 127, 64), ...nullTerminatedRange(1, 12), cc('mod', 2, 40, 1)] },
            });

            const right = split(prepared, 4).state.ccByClipId.right ?? [];

            expect(right.slice(6)).toEqual([cc('cc-split:right:0', 0, 127, 64), cc('cc-split:right:7', 0, 40, 1)]);
            expect(declared(right.slice(0, 6)).map(([controller]) => controller)).toEqual([
                RPN_MSB,
                RPN_LSB,
                DATA_MSB,
                DATA_LSB,
                RPN_MSB,
                RPN_LSB,
            ]);
        });

        it('leaves a channel the right clip already opens a registered parameter on to the rows it holds', () => {
            const own = cc('own', 0, 0, RPN_MSB, 0);
            const prepared = state({
                ccByClipId: {
                    source: [...nullTerminatedRange(1, 12, 0, 'low'), ...nullTerminatedRange(1, 24, 1, 'high')],
                    right: [own],
                },
            });

            const right = split(prepared, 4).state.ccByClipId.right ?? [];

            expect(right[0]).toEqual(own);
            expect(right.filter((row) => row.channel === 0)).toEqual([own]);
            expect(declared(right.filter((row) => row.channel === 1))).toContainEqual([DATA_MSB, 24]);
        });

        it('declares the state of a channel whose rows on the right clip are not on its origin or are not registered-parameter messages', () => {
            const pedal = cc('pedal', 0, 127, 64, 0);
            const later = cc('later', 3, 5, DATA_MSB, 0);
            const prepared = state({
                ccByClipId: { source: nullTerminatedRange(1, 12), right: [pedal, later] },
            });

            const right = split(prepared, 4).state.ccByClipId.right ?? [];

            expect(right.slice(0, 2)).toEqual([pedal, later]);
            expect(declared(right.slice(2))).toEqual([
                [RPN_MSB, 0],
                [RPN_LSB, 0],
                [DATA_MSB, 12],
                [DATA_LSB, 0],
                [RPN_MSB, 127],
                [RPN_LSB, 127],
            ]);
        });

        it('yields the same declaration ids every time the command is applied to the same state', () => {
            const prepared = state({ ccByClipId: { source: nullTerminatedRange(1, 12) } });

            const first = split(prepared, 4).state.ccByClipId.right;
            const second = split(prepared, 4).state.ccByClipId.right;

            expect(second).toEqual(first);
            expect(new Set(first?.map((row) => row.id)).size).toBe(first?.length);
        });

        it('declares controller and bend-range state at a comp-retained window head when dropped between kept range and window (#5527)', () => {
            const prepared = state({
                ccByClipId: {
                    source: [
                        ...nullTerminatedRange(0, 12, 0, 'keep'),
                        ...nullTerminatedRange(5, 24, 0, 'gap'),
                        cc('mod-gap', 5, 99, 1, 0),
                    ],
                },
                pitchBendByClipId: {
                    source: [pitchBend('pb-window', 9, 4096, 0)],
                },
            });

            const result = transformMidiGlobalTimeState({
                state: prepared,
                commands: [
                    {
                        type: 'split-notes',
                        sourceClipId: 'source',
                        targetClipId: 'right',
                        discardBeforeBeat: 2,
                        splitBeat: 3,
                        retainOnSourceWindows: [{ start: 8, end: 12 }],
                    },
                ],
                targetNoteIds: [],
            });

            expect(result.status).toBe('ready');
            const sourceCcs = result.state.ccByClipId.source ?? [];
            const readRange = createStoredBendRangeReader(sourceCcs);
            expect(readRange(0, 1)).toBe(12);
            expect(readRange(0, 9)).toBe(24);
            expect(sourceCcs).toContainEqual(expect.objectContaining({ beat: 8, controller: 1, value: 99, channel: 0 }));

            const bends = projectChannelBend({
                clips: [
                    {
                        clip: { id: 'source', startBeat: 0, endBeat: 12, duration: 12, midiOffsetBeats: 0 },
                        controlChanges: sourceCcs,
                        pitchBends: result.state.pitchBendByClipId.source ?? [],
                    },
                ],
                frameAtBeat: (beat) => Math.round(beat * 24000),
            });
            expect(bends.find((point) => point.beat === 9)?.rangeSemitones).toBe(24);
        });

        it('preserves the recorded bend range of a pitch bend carried into a retained window and restores the window-head range before window end', () => {
            const prepared = state({
                ccByClipId: {
                    source: [
                        ...nullTerminatedRange(0, 12, 0, 'keep'),
                        ...nullTerminatedRange(5, 24, 0, 'gap'),
                    ],
                },
                pitchBendByClipId: {
                    source: [pitchBend('pb-gap', 4, 4096, 0), pitchBend('pb-window', 9, 2048, 0)],
                },
            });

            const result = transformMidiGlobalTimeState({
                state: prepared,
                commands: [
                    {
                        type: 'split-notes',
                        sourceClipId: 'source',
                        targetClipId: 'right',
                        discardBeforeBeat: 2,
                        splitBeat: 3,
                        retainOnSourceWindows: [{ start: 8, end: 12 }],
                    },
                ],
                targetNoteIds: [],
            });

            expect(result.status).toBe('ready');
            const sourceCcs = result.state.ccByClipId.source ?? [];
            const sourceBends = result.state.pitchBendByClipId.source ?? [];
            const bends = projectChannelBend({
                clips: [
                    {
                        clip: { id: 'source', startBeat: 0, endBeat: 12, duration: 12, midiOffsetBeats: 0 },
                        controlChanges: sourceCcs,
                        pitchBends: sourceBends,
                    },
                ],
                frameAtBeat: (beat) => Math.round(beat * 24000),
            });
            expect(bends.find((point) => point.value === 4096)).toMatchObject({
                beat: 8,
                rangeSemitones: 12,
            });
            expect(bends.find((point) => point.value === 2048)).toMatchObject({
                beat: 9,
                rangeSemitones: 24,
            });
            const returnRows = sourceCcs.filter((row) => row.id.includes(':rpn-after-carried-'));
            expect(returnRows.length).toBeGreaterThan(0);
            expect(returnRows.every((row) => row.beat > 8 && row.beat <= 12)).toBe(true);
        });

        it('keeps dual carried pitch bends (unscoped and channel-scoped) at distinct sub-frame beats with their own recorded ranges', () => {
            const prepared = state({
                ccByClipId: {
                    source: [
                        ...nullTerminatedRange(0, 12, 0, 'keep'),
                        ...nullTerminatedRange(5, 24, 0, 'gap'),
                    ],
                },
                pitchBendByClipId: {
                    source: [
                        { id: 'pb-unscoped', value: 1111, beat: 4, channel: 0 },
                        { id: 'pb-scoped', value: 2222, beat: 6.5, channel: 0, channelScoped: true },
                    ],
                },
            });

            const result = transformMidiGlobalTimeState({
                state: prepared,
                commands: [
                    {
                        type: 'split-notes',
                        sourceClipId: 'source',
                        targetClipId: 'right',
                        discardBeforeBeat: 2,
                        splitBeat: 3,
                        retainOnSourceWindows: [{ start: 8, end: 12 }],
                    },
                ],
                targetNoteIds: [],
            });

            expect(result.status).toBe('ready');
            const sourceCcs = result.state.ccByClipId.source ?? [];
            const sourceBends = result.state.pitchBendByClipId.source ?? [];
            const bends = projectChannelBend({
                clips: [
                    {
                        clip: { id: 'source', startBeat: 0, endBeat: 12, duration: 12, midiOffsetBeats: 0 },
                        controlChanges: sourceCcs,
                        pitchBends: sourceBends,
                    },
                ],
                frameAtBeat: (beat) => Math.round(beat * 24000),
            });
            const unscoped = bends.find((point) => point.value === 1111);
            const scoped = bends.find((point) => point.value === 2222);
            expect(unscoped).toMatchObject({ beat: 8, rangeSemitones: 12, channelScoped: false });
            expect(scoped).toMatchObject({ rangeSemitones: 24, channelScoped: true });
            expect(scoped?.beat).toBeGreaterThan(8);
            expect(scoped?.beat).toBeLessThan(12);
        });

        it('suppresses redundant lane carry when a retained window has its own row at start, while ordering RPN declarations ahead of the window start RPN row', () => {
            const ownCc = cc('own-cc', 8, 12, 1, 0);
            const ownRpn = cc('own-rpn', 8, 0, RPN_MSB, 0);
            const ownPb = pitchBend('own-pb', 8, 3000, 0);
            const prepared = state({
                ccByClipId: {
                    source: [
                        ...nullTerminatedRange(5, 24, 0, 'gap'),
                        cc('gap-cc', 5, 99, 1, 0),
                        ownCc,
                        ownRpn,
                    ],
                },
                pitchBendByClipId: {
                    source: [pitchBend('gap-pb', 5, 1000, 0), ownPb],
                },
            });

            const result = transformMidiGlobalTimeState({
                state: prepared,
                commands: [
                    {
                        type: 'split-notes',
                        sourceClipId: 'source',
                        targetClipId: 'right',
                        discardBeforeBeat: 2,
                        splitBeat: 3,
                        retainOnSourceWindows: [{ start: 8, end: 12 }],
                    },
                ],
                targetNoteIds: [],
            });

            expect(result.status).toBe('ready');
            const sourceCcs = result.state.ccByClipId.source ?? [];
            expect(sourceCcs.filter((row) => row.controller === 1 && row.beat === 8)).toEqual([ownCc]);
            expect(result.state.pitchBendByClipId.source).toEqual([ownPb]);

            const ownRpnIndex = sourceCcs.findIndex((row) => row.id === 'own-rpn');
            const declIndices = sourceCcs
                .map((row, index) => (row.id.includes(':retain:right:0:rpn-') ? index : -1))
                .filter((index) => index >= 0);
            expect(declIndices.length).toBeGreaterThan(0);
            expect(declIndices.every((index) => index < ownRpnIndex)).toBe(true);
        });

        it('normalizes unsorted, overlapping, and adjacent retained windows and carries only real state changes across disjoint windows', () => {
            const prepared = state({
                ccByClipId: {
                    source: [
                        ...nullTerminatedRange(0, 12, 0, 'keep'),
                        ...nullTerminatedRange(4, 24, 0, 'gap1'),
                        cc('cc-gap1', 4, 80, 1, 0),
                        ...nullTerminatedRange(13, 36, 0, 'gap2'),
                        cc('cc-gap2', 13, 40, 1, 0),
                    ],
                },
            });

            const result = transformMidiGlobalTimeState({
                state: prepared,
                commands: [
                    {
                        type: 'split-notes',
                        sourceClipId: 'source',
                        targetClipId: 'right',
                        discardBeforeBeat: 2,
                        splitBeat: 3,
                        retainOnSourceWindows: [
                            { start: 15, end: 18 },
                            { start: 10, end: 12 },
                            { start: 8, end: 10 },
                        ],
                    },
                ],
                targetNoteIds: [],
            });

            expect(result.status).toBe('ready');
            const sourceCcs = result.state.ccByClipId.source ?? [];
            expect(sourceCcs.some((row) => row.beat === 10)).toBe(false);
            expect(sourceCcs.filter((row) => row.controller === 1 && row.beat === 8)).toHaveLength(1);
            expect(sourceCcs.filter((row) => row.controller === 1 && row.beat === 15)).toHaveLength(1);

            const readRange = createStoredBendRangeReader(sourceCcs);
            expect(readRange(0, 1)).toBe(12);
            expect(readRange(0, 9)).toBe(24);
            expect(readRange(0, 16)).toBe(36);

            // Second disjoint window with no change in gap 2 must not re-carry CC1 or re-declare RPN.
            const noChangeGap2 = transformMidiGlobalTimeState({
                state: state({
                    ccByClipId: {
                        source: [
                            ...nullTerminatedRange(0, 12, 0, 'keep'),
                            ...nullTerminatedRange(4, 24, 0, 'gap1'),
                            cc('cc-gap1', 4, 80, 1, 0),
                        ],
                    },
                }),
                commands: [
                    {
                        type: 'split-notes',
                        sourceClipId: 'source',
                        targetClipId: 'right',
                        discardBeforeBeat: 2,
                        splitBeat: 3,
                        retainOnSourceWindows: [
                            { start: 8, end: 12 },
                            { start: 15, end: 18 },
                        ],
                    },
                ],
                targetNoteIds: [],
            });
            const noChangeCcs = noChangeGap2.state.ccByClipId.source ?? [];
            expect(noChangeCcs.some((row) => row.beat === 15)).toBe(false);
        });

        it('is a deterministic no-op when nothing changed in the gap and replaces source array even when drop and synthesize lengths match', () => {
            const cleanSource = [cc('keep', 1, 64, 1, 0), cc('in-win', 9, 32, 1, 0)];
            const cleanPrepared = state({ ccByClipId: { source: cleanSource } });
            const cleanResult = transformMidiGlobalTimeState({
                state: cleanPrepared,
                commands: [
                    {
                        type: 'split-notes',
                        sourceClipId: 'source',
                        targetClipId: 'right',
                        discardBeforeBeat: 2,
                        splitBeat: 3,
                        retainOnSourceWindows: [{ start: 8, end: 12 }],
                    },
                ],
                targetNoteIds: [],
            });
            expect(cleanResult.state.ccByClipId.source).toBe(cleanSource);

            const sameLengthSource = [cc('dropped', 5, 99, 1, 0)];
            const sameLengthPrepared = state({ ccByClipId: { source: sameLengthSource } });
            const command: Extract<MidiGlobalTimeCommand, { type: 'split-notes' }> = {
                type: 'split-notes',
                sourceClipId: 'source',
                targetClipId: 'right',
                discardBeforeBeat: 2,
                splitBeat: 3,
                retainOnSourceWindows: [{ start: 8, end: 12 }],
            };
            const first = transformMidiGlobalTimeState({ state: sameLengthPrepared, commands: [command], targetNoteIds: [] });
            const second = transformMidiGlobalTimeState({ state: sameLengthPrepared, commands: [command], targetNoteIds: [] });
            expect(first.state.ccByClipId.source).not.toBe(sameLengthSource);
            expect(first.state.ccByClipId.source).toEqual([
                expect.objectContaining({ beat: 8, controller: 1, value: 99, channel: 0 }),
            ]);
            expect(second.state.ccByClipId.source).toEqual(first.state.ccByClipId.source);
        });
    });
});

describe('transformMidiGlobalTimeState copy controllers and pitch bends', () => {
    function cc(id: string, beat: number, value: number, controller: number, channel: number) {
        return { id, controller, value, beat, channel };
    }

    function pitchBend(id: string, beat: number, value: number, channel: number) {
        return { id, value, beat, channel };
    }

    const copy: MidiGlobalTimeCommand[] = [{ type: 'copy-notes', sourceClipId: 'source', targetClipId: 'target' }];

    function createSource() {
        return state({
            notesByClipId: { source: [{ id: 'n', pitch: 60, startBeat: 0, duration: 1, velocity: 90 }] },
            ccByClipId: {
                source: [cc('a', 1, 127, 64, 0), cc('b', 1, 0, 64, 0), cc('c', 2, 90, 64, 3), cc('d', 2, 10, 1, 0)],
            },
            pitchBendByClipId: { source: [pitchBend('p0', 1, 4096, 0), pitchBend('p1', 3, -2048, 2)] },
        });
    }

    it('copies the controller and pitch bend lanes with deterministic ids and leaves the source alone', () => {
        const prepared = createSource();
        const sourceCc = structuredClone(prepared.ccByClipId.source);
        const sourcePitchBend = structuredClone(prepared.pitchBendByClipId.source);

        const result = transformMidiGlobalTimeState({ state: prepared, commands: copy, targetNoteIds: ['clone'] });
        const replay = transformMidiGlobalTimeState({ state: prepared, commands: copy, targetNoteIds: ['clone'] });

        expect(result.status).toBe('ready');
        expect(result.hasChanges).toBe(true);
        expect(result.state.ccByClipId.target).toEqual([
            cc('cc-dup:target:0', 1, 127, 64, 0),
            cc('cc-dup:target:1', 1, 0, 64, 0),
            cc('cc-dup:target:2', 2, 90, 64, 3),
            cc('cc-dup:target:3', 2, 10, 1, 0),
        ]);
        expect(result.state.pitchBendByClipId.target).toEqual([
            pitchBend('pb-dup:target:0', 1, 4096, 0),
            pitchBend('pb-dup:target:1', 3, -2048, 2),
        ]);
        expect(replay.state.ccByClipId.target).toEqual(result.state.ccByClipId.target);
        expect(replay.state.pitchBendByClipId.target).toEqual(result.state.pitchBendByClipId.target);
        expect(result.state.ccByClipId.source).toEqual(sourceCc);
        expect(result.state.pitchBendByClipId.source).toEqual(sourcePitchBend);
        expect(prepared.ccByClipId.source).toEqual(sourceCc);
    });

    it('copies the controllers of a clip that holds no notes without requesting note identities', () => {
        const prepared = state({ ccByClipId: { source: [cc('a', 1, 127, 64, 0)] } });

        const result = transformMidiGlobalTimeState({ state: prepared, commands: copy });

        expect(result.status).toBe('ready');
        expect(result.hasChanges).toBe(true);
        expect(result.identityRequests).toEqual([]);
        expect(result.state.notesByClipId).toBe(prepared.notesByClipId);
        expect(result.state.ccByClipId.target).toEqual([cc('cc-dup:target:0', 1, 127, 64, 0)]);
    });

    it('appends the copied lanes after rows the target already holds', () => {
        const prepared = state({
            ccByClipId: { source: [cc('a', 1, 127, 64, 0)], target: [cc('keep', 0, 5, 1, 0)] },
        });

        const result = transformMidiGlobalTimeState({ state: prepared, commands: copy });

        expect(result.state.ccByClipId.target).toEqual([cc('keep', 0, 5, 1, 0), cc('cc-dup:target:0', 1, 127, 64, 0)]);
        expect(result.state.pitchBendByClipId).toBe(prepared.pitchBendByClipId);
    });
});
