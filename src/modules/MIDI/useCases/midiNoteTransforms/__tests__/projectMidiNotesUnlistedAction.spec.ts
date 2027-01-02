import { describe, expect, it } from 'vitest';

import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';

import { midiStore } from '../../../stores/midiStore';
import { copyMidiArticulationsToNotes } from '../../../transformers/copyMidiArticulationsToNotes';
import { invertMidiNotes } from '../../../transformers/invertMidiNotes';
import { quantizeMidiNoteLengths } from '../../../transformers/quantizeMidiNoteLengths';
import { quantizeMidiNotes } from '../../../transformers/quantizeMidiNotes';
import { retrogradeMidiNotes } from '../../../transformers/retrogradeMidiNotes';
import { scaleMidiVelocities } from '../../../transformers/scaleMidiVelocities';
import { setMidiVelocities } from '../../../transformers/setMidiVelocities';
import { transposeMidiNotes } from '../../../transformers/transposeMidiNotes';
import { projectMidiNotesByClipIdThroughRestores } from '../projectMidiNotesByClipIdThroughRestores';
import { projectShortMidiOverlapRemoval } from '../projectShortMidiOverlapRemoval';

describe('projectMidiNotesByClipIdThroughRestores', () => {
    it('leaves the live notes buckets as they were for an action that writes no notes', () => {
        const before = projectMidiNotesByClipIdThroughRestores([]);

        expect(projectMidiNotesByClipIdThroughRestores([{ type: 'togglePlayback' }])).toEqual(before);
        expect(midiStore.value?.notesByClipId ?? {}).toEqual(before);
    });

    function seedClip(): void {
        midiStore.set({
            notesByClipId: {
                'clip-1': [
                    { id: 'a', pitch: 60, startBeat: 0, duration: 1, velocity: 20 },
                    { id: 'b', pitch: 62, startBeat: 1, duration: 1, velocity: 100 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
    }

    it('projects scaleVelocities onto a held clip and ignores a clip it holds no notes for', () => {
        seedClip();

        const projected = projectMidiNotesByClipIdThroughRestores([
            {
                type: 'scaleVelocities',
                payload: { clipId: 'clip-1', curve: 'linear', minVelocity: 40, maxVelocity: 80 },
            },
            { type: 'scaleVelocities', payload: { clipId: 'missing', curve: 'linear' } },
        ]);

        expect(projected['clip-1']?.map((n) => n.velocity)).toEqual([40, 80]);
        expect(Object.keys(projected)).toEqual(['clip-1']);
        expect(midiStore.value?.notesByClipId['clip-1']?.map((n) => n.velocity)).toEqual([20, 100]);
    });

    it('projects humanizeNotes only once its seed is minted', () => {
        seedClip();
        const unseeded = projectMidiNotesByClipIdThroughRestores([
            { type: 'humanizeNotes', payload: { clipId: 'clip-1', amount: 1 } },
        ]);
        const seeded = projectMidiNotesByClipIdThroughRestores([
            { type: 'humanizeNotes', payload: { clipId: 'clip-1', amount: 1, seed: 7 } },
        ]);
        const missingClip = projectMidiNotesByClipIdThroughRestores([
            { type: 'humanizeNotes', payload: { clipId: 'missing', amount: 1, seed: 7 } },
        ]);

        expect(unseeded['clip-1']).toEqual(midiStore.value?.notesByClipId['clip-1']);
        expect(seeded['clip-1']).not.toEqual(midiStore.value?.notesByClipId['clip-1']);
        expect(Object.keys(missingClip)).toEqual(['clip-1']);
        expect(missingClip['clip-1']).toEqual(midiStore.value?.notesByClipId['clip-1']);
    });

    it('projects appendOverdubControllers onto absent and existing clips without duplicating existing ids', () => {
        seedClip();
        const duplicate = { id: 'a', pitch: 60, startBeat: 0, duration: 1, velocity: 20 };
        const addedExistingClip = { id: 'c', pitch: 64, startBeat: 2, duration: 1, velocity: 90 };
        const addedAbsentClip = { id: 'd', pitch: 67, startBeat: 0.5, duration: 0.5, velocity: 85 };

        const projected = projectMidiNotesByClipIdThroughRestores([
            {
                type: 'appendOverdubControllers',
                payload: {
                    clips: [
                        { clipId: 'clip-1', notes: [duplicate, addedExistingClip], cc: [], pitchBend: [] },
                        { clipId: 'clip-absent', notes: [addedAbsentClip], cc: [], pitchBend: [] },
                    ],
                },
            },
        ]);

        expect(projected['clip-1']?.map((note) => note.id)).toEqual(['a', 'b', 'c']);
        expect(projected['clip-absent']?.map((note) => note.id)).toEqual(['d']);
    });

    it('projects removeOverdubControllers by noteIds and honors notesListExisted', () => {
        seedClip();

        const keptPartial = projectMidiNotesByClipIdThroughRestores([
            {
                type: 'removeOverdubControllers',
                payload: {
                    clips: [
                        {
                            clipId: 'clip-1',
                            noteIds: ['b'],
                            notesListExisted: true,
                            ccIds: [],
                            pitchBendIds: [],
                            ccListExisted: false,
                            pitchBendListExisted: false,
                        },
                    ],
                },
            },
        ]);
        expect(keptPartial['clip-1']?.map((note) => note.id)).toEqual(['a']);

        const deletedEmpty = projectMidiNotesByClipIdThroughRestores([
            {
                type: 'removeOverdubControllers',
                payload: {
                    clips: [
                        {
                            clipId: 'clip-1',
                            noteIds: ['a', 'b'],
                            notesListExisted: false,
                            ccIds: [],
                            pitchBendIds: [],
                            ccListExisted: false,
                            pitchBendListExisted: false,
                        },
                    ],
                },
            },
        ]);
        expect(Object.hasOwn(deletedEmpty, 'clip-1')).toBe(false);

        const retainedEmpty = projectMidiNotesByClipIdThroughRestores([
            {
                type: 'removeOverdubControllers',
                payload: {
                    clips: [
                        {
                            clipId: 'clip-1',
                            noteIds: ['a', 'b'],
                            notesListExisted: true,
                            ccIds: [],
                            pitchBendIds: [],
                            ccListExisted: false,
                            pitchBendListExisted: false,
                        },
                    ],
                },
            },
        ]);
        expect(Object.hasOwn(retainedEmpty, 'clip-1')).toBe(true);
        expect(retainedEmpty['clip-1']).toEqual([]);
    });

    it('leaves notes untouched for overdub controller actions that name no note rows', () => {
        seedClip();
        const before = structuredClone(midiStore.value!.notesByClipId);

        const appendedWithoutNotes = projectMidiNotesByClipIdThroughRestores([
            {
                type: 'appendOverdubControllers',
                payload: {
                    clips: [
                        {
                            clipId: 'clip-1',
                            cc: [{ id: 'cc-1', controller: 1, value: 64, beat: 0, channel: 0 }],
                            pitchBend: [],
                        },
                        {
                            clipId: 'clip-1',
                            notes: [],
                            cc: [{ id: 'cc-2', controller: 1, value: 65, beat: 1, channel: 0 }],
                            pitchBend: [],
                        },
                    ],
                },
            },
        ]);
        const removedWithoutNoteIds = projectMidiNotesByClipIdThroughRestores([
            {
                type: 'removeOverdubControllers',
                payload: {
                    clips: [
                        {
                            clipId: 'clip-1',
                            ccIds: ['cc-1'],
                            pitchBendIds: [],
                            ccListExisted: false,
                            pitchBendListExisted: false,
                        },
                        {
                            clipId: 'clip-1',
                            noteIds: [],
                            notesListExisted: false,
                            ccIds: [],
                            pitchBendIds: [],
                            ccListExisted: false,
                            pitchBendListExisted: false,
                        },
                    ],
                },
            },
        ]);
        const removedFromAbsentBucket = projectMidiNotesByClipIdThroughRestores([
            {
                type: 'removeOverdubControllers',
                payload: {
                    clips: [
                        {
                            clipId: 'clip-absent',
                            noteIds: ['missing-note'],
                            notesListExisted: false,
                            ccIds: [],
                            pitchBendIds: [],
                            ccListExisted: false,
                            pitchBendListExisted: false,
                        },
                    ],
                },
            },
        ]);

        expect(appendedWithoutNotes).toEqual(before);
        expect(removedWithoutNoteIds).toEqual(before);
        expect(removedFromAbsentBucket).toEqual(before);
    });

    it('projects transposeNotes, quantizeNotes, quantizeNoteLengths, invertNotes, retrogradeNotes, scaleAllVelocities, and setAllVelocities', () => {
        seedClip();
        const initialNotes = structuredClone(midiStore.value!.notesByClipId['clip-1']!);
        const oddNotes = [
            { id: 'a', pitch: 60, startBeat: 0.11, duration: 0.375, velocity: 40 },
            { id: 'b', pitch: 67, startBeat: 1.18, duration: 0.625, velocity: 100 },
        ];
        midiStore.set({
            notesByClipId: { 'clip-1': oddNotes },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const liveBefore = structuredClone(midiStore.value!.notesByClipId['clip-1']!);

        const projectedTranspose = projectMidiNotesByClipIdThroughRestores([
            { type: 'transposeNotes', payload: { clipId: 'clip-1', semitones: 5, noteIds: ['a'] } },
            { type: 'transposeNotes', payload: { clipId: 'missing', semitones: 5 } },
        ]);
        expect(projectedTranspose['clip-1']).toEqual(
            transposeMidiNotes({ notes: liveBefore, semitones: 5, noteIds: ['a'] })
        );
        expect(Object.keys(projectedTranspose)).toEqual(['clip-1']);

        const projectedQuantize = projectMidiNotesByClipIdThroughRestores([
            {
                type: 'quantizeNotes',
                payload: { clipId: 'clip-1', gridSize: 0.25, strength: 0.5, swing: 0.1, noteIds: ['a'] },
            },
            { type: 'quantizeNotes', payload: { clipId: 'missing', gridSize: 0.25 } },
        ]);
        expect(projectedQuantize['clip-1']).toEqual(
            quantizeMidiNotes({ notes: liveBefore, gridSize: 0.25, strength: 0.5, swing: 0.1, noteIds: ['a'] })
        );
        expect(Object.keys(projectedQuantize)).toEqual(['clip-1']);

        const projectedLengths = projectMidiNotesByClipIdThroughRestores([
            { type: 'quantizeNoteLengths', payload: { clipId: 'clip-1', gridSize: 0.5, noteIds: ['b'] } },
            { type: 'quantizeNoteLengths', payload: { clipId: 'missing', gridSize: 0.5 } },
        ]);
        expect(projectedLengths['clip-1']).toEqual(
            quantizeMidiNoteLengths({ notes: liveBefore, gridSize: 0.5, noteIds: ['b'] })
        );
        expect(Object.keys(projectedLengths)).toEqual(['clip-1']);

        const projectedInvert = projectMidiNotesByClipIdThroughRestores([
            { type: 'invertNotes', payload: { clipId: 'clip-1' } },
            { type: 'invertNotes', payload: { clipId: 'missing' } },
        ]);
        expect(projectedInvert['clip-1']).toEqual(invertMidiNotes(liveBefore));
        expect(Object.keys(projectedInvert)).toEqual(['clip-1']);

        const projectedRetrograde = projectMidiNotesByClipIdThroughRestores([
            { type: 'retrogradeNotes', payload: { clipId: 'clip-1' } },
            { type: 'retrogradeNotes', payload: { clipId: 'missing' } },
        ]);
        expect(projectedRetrograde['clip-1']).toEqual(retrogradeMidiNotes(liveBefore));
        expect(Object.keys(projectedRetrograde)).toEqual(['clip-1']);

        const projectedScaleAll = projectMidiNotesByClipIdThroughRestores([
            { type: 'scaleAllVelocities', payload: { clipId: 'clip-1', factor: 0.5 } },
            { type: 'scaleAllVelocities', payload: { clipId: 'missing', factor: 0.5 } },
        ]);
        expect(projectedScaleAll['clip-1']).toEqual(scaleMidiVelocities({ notes: liveBefore, factor: 0.5 }));
        expect(Object.keys(projectedScaleAll)).toEqual(['clip-1']);

        const projectedSetAll = projectMidiNotesByClipIdThroughRestores([
            { type: 'setAllVelocities', payload: { clipId: 'clip-1', velocity: 96 } },
            { type: 'setAllVelocities', payload: { clipId: 'missing', velocity: 96 } },
        ]);
        expect(projectedSetAll['clip-1']).toEqual(setMidiVelocities({ notes: liveBefore, velocity: 96 }));
        expect(Object.keys(projectedSetAll)).toEqual(['clip-1']);

        expect(midiStore.value?.notesByClipId['clip-1']).toEqual(liveBefore);
        expect(initialNotes).not.toEqual(liveBefore);
    });

    it('projects removeShortMidiOverlaps only when expectedNotes matches and leaves live store untouched', () => {
        const overlappingNotes = [
            { id: 'a', pitch: 60, startBeat: 0, duration: 1.02, velocity: 80 },
            { id: 'b', pitch: 60, startBeat: 1, duration: 0.5, velocity: 90 },
        ];
        midiStore.set({
            notesByClipId: { 'clip-1': structuredClone(overlappingNotes) },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const expected = projectShortMidiOverlapRemoval({
            notes: overlappingNotes,
            tempo: 120,
            maximumOverlapMs: 30,
        })!;

        const matched = projectMidiNotesByClipIdThroughRestores([
            {
                type: 'removeShortMidiOverlaps',
                payload: {
                    clipId: 'clip-1',
                    expectedTrackId: 'track-1',
                    trackName: 'MIDI',
                    clipName: 'Clip 1',
                    expectedTempo: 120,
                    maximumOverlapMs: 30,
                    expectedTrackFrozen: false,
                    expectedClipLocked: false,
                    expectedNotes: structuredClone(overlappingNotes),
                },
            },
            {
                type: 'removeShortMidiOverlaps',
                payload: {
                    clipId: 'missing',
                    expectedTrackId: 'track-1',
                    trackName: 'MIDI',
                    clipName: 'Missing',
                    expectedTempo: 120,
                    maximumOverlapMs: 30,
                    expectedTrackFrozen: false,
                    expectedClipLocked: false,
                    expectedNotes: structuredClone(overlappingNotes),
                },
            },
        ]);
        expect(matched['clip-1']).toEqual(expected.notes);
        expect(Object.keys(matched)).toEqual(['clip-1']);

        const mismatched = projectMidiNotesByClipIdThroughRestores([
            {
                type: 'removeShortMidiOverlaps',
                payload: {
                    clipId: 'clip-1',
                    expectedTrackId: 'track-1',
                    trackName: 'MIDI',
                    clipName: 'Clip 1',
                    expectedTempo: 120,
                    maximumOverlapMs: 30,
                    expectedTrackFrozen: false,
                    expectedClipLocked: false,
                    expectedNotes: [{ ...overlappingNotes[0]!, velocity: 12 }, overlappingNotes[1]!],
                },
            },
        ]);
        expect(mismatched['clip-1']).toEqual(overlappingNotes);
        expect(midiStore.value?.notesByClipId['clip-1']).toEqual(overlappingNotes);
    });

    it('projects copyMidiArticulations only when source and target notes match and leaves live store untouched', () => {
        const sourceNotes = [
            { id: 's1', pitch: 60, startBeat: 0, duration: 1, velocity: 80, articulation: 'staccato' },
        ];
        const targetNotes = [{ id: 't1', pitch: 64, startBeat: 0, duration: 1, velocity: 90 }];
        midiStore.set({
            notesByClipId: {
                source: structuredClone(sourceNotes),
                target: structuredClone(targetNotes),
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const expected = copyMidiArticulationsToNotes({
            sourceNotes,
            targetNotes,
            notePairs: [{ sourceNoteId: 's1', targetNoteId: 't1' }],
        })!;

        const matched = projectMidiNotesByClipIdThroughRestores([
            {
                type: 'copyMidiArticulations',
                payload: {
                    trackId: 'track-1',
                    sourceClipId: 'source',
                    targetClipId: 'target',
                    notePairs: [{ sourceNoteId: 's1', targetNoteId: 't1' }],
                    expectedSourceNotes: structuredClone(sourceNotes),
                    expectedTargetNotes: structuredClone(targetNotes),
                    expectedTrackFrozen: false,
                    expectedSourceClipLocked: false,
                    expectedTargetClipLocked: false,
                },
            },
            {
                type: 'copyMidiArticulations',
                payload: {
                    trackId: 'track-1',
                    sourceClipId: 'missing',
                    targetClipId: 'target',
                    notePairs: [{ sourceNoteId: 's1', targetNoteId: 't1' }],
                    expectedSourceNotes: structuredClone(sourceNotes),
                    expectedTargetNotes: structuredClone(targetNotes),
                    expectedTrackFrozen: false,
                    expectedSourceClipLocked: false,
                    expectedTargetClipLocked: false,
                },
            },
        ]);
        expect(matched.target).toEqual(expected);
        expect(matched.source).toEqual(sourceNotes);

        const mismatchedSource = projectMidiNotesByClipIdThroughRestores([
            {
                type: 'copyMidiArticulations',
                payload: {
                    trackId: 'track-1',
                    sourceClipId: 'source',
                    targetClipId: 'target',
                    notePairs: [{ sourceNoteId: 's1', targetNoteId: 't1' }],
                    expectedSourceNotes: [{ ...sourceNotes[0]!, articulation: 'legato' }],
                    expectedTargetNotes: structuredClone(targetNotes),
                    expectedTrackFrozen: false,
                    expectedSourceClipLocked: false,
                    expectedTargetClipLocked: false,
                },
            },
        ]);
        expect(mismatchedSource.target).toEqual(targetNotes);

        const mismatchedTarget = projectMidiNotesByClipIdThroughRestores([
            {
                type: 'copyMidiArticulations',
                payload: {
                    trackId: 'track-1',
                    sourceClipId: 'source',
                    targetClipId: 'target',
                    notePairs: [{ sourceNoteId: 's1', targetNoteId: 't1' }],
                    expectedSourceNotes: structuredClone(sourceNotes),
                    expectedTargetNotes: [{ ...targetNotes[0]!, pitch: 72 }],
                    expectedTrackFrozen: false,
                    expectedSourceClipLocked: false,
                    expectedTargetClipLocked: false,
                },
            },
        ]);
        expect(mismatchedTarget.target).toEqual(targetNotes);
        expect(midiStore.value?.notesByClipId.target).toEqual(targetNotes);
    });

    it('projects quantizeNotes onto the song grid for live, added, and moved clips in the batch', () => {
        const track = createTrack({ id: 'track-1', kind: 'midi', name: 'MIDI', withoutDefaultDevice: true });
        try {
            trackStore.set({
                ...defaultTrackState,
                tracks: [
                    {
                        ...track,
                        clips: [
                            {
                                id: 'clip-live',
                                trackId: 'track-1',
                                name: 'Live',
                                type: 'midi',
                                startBeat: 5.37,
                                endBeat: 9.37,
                                fadeInBeats: 0,
                                fadeOutBeats: 0,
                                gain: 1,
                                color: '#00aaff',
                                locked: false,
                                muted: false,
                            },
                            {
                                id: 'clip-moved',
                                trackId: 'track-1',
                                name: 'Moved',
                                type: 'midi',
                                startBeat: 0,
                                endBeat: 4,
                                fadeInBeats: 0,
                                fadeOutBeats: 0,
                                gain: 1,
                                color: '#00aaff',
                                locked: false,
                                muted: false,
                            },
                        ],
                    },
                ],
            });
            midiStore.set({
                notesByClipId: {
                    'clip-live': [{ id: 'n1', pitch: 60, startBeat: 0.65, duration: 0.5, velocity: 100 }],
                    'clip-added': [{ id: 'n2', pitch: 60, startBeat: 0.65, duration: 0.5, velocity: 100 }],
                    'clip-moved': [{ id: 'n3', pitch: 60, startBeat: 0.65, duration: 0.5, velocity: 100 }],
                },
                ccByClipId: {},
                pitchBendByClipId: {},
            });

            const projected = projectMidiNotesByClipIdThroughRestores([
                { type: 'quantizeNotes', payload: { clipId: 'clip-live', gridSize: 0.25 } },
                {
                    type: 'addClip',
                    payload: {
                        id: 'clip-added',
                        trackId: 'track-1',
                        name: 'Added',
                        startBeat: 5.37,
                        endBeat: 9.37,
                        type: 'midi',
                    },
                },
                { type: 'quantizeNotes', payload: { clipId: 'clip-added', gridSize: 0.25 } },
                { type: 'moveClip', payload: { clipId: 'clip-moved', trackId: 'track-1', startBeat: 5.37 } },
                { type: 'quantizeNotes', payload: { clipId: 'clip-moved', gridSize: 0.25 } },
            ]);

            expect(projected['clip-live']?.[0]?.startBeat).toBeCloseTo(0.63, 10);
            expect(projected['clip-added']?.[0]?.startBeat).toBeCloseTo(0.63, 10);
            expect(projected['clip-moved']?.[0]?.startBeat).toBeCloseTo(0.63, 10);
        } finally {
            trackStore.set(structuredClone(defaultTrackState));
        }
    });

    it('projects quantizeNotes onto the song grid after nudgeClip, trimClipEnd, and restoreClipLoop', () => {
        const track = createTrack({ id: 'track-1', kind: 'midi', name: 'MIDI', withoutDefaultDevice: true });
        try {
            trackStore.set({
                ...defaultTrackState,
                tracks: [
                    {
                        ...track,
                        clips: [
                            {
                                id: 'clip-nudged',
                                trackId: 'track-1',
                                name: 'Nudged',
                                type: 'midi',
                                startBeat: 0,
                                endBeat: 4,
                                fadeInBeats: 0,
                                fadeOutBeats: 0,
                                gain: 1,
                                color: '#00aaff',
                                locked: false,
                                muted: false,
                            },
                            {
                                id: 'clip-loop-end',
                                trackId: 'track-1',
                                name: 'Loop end',
                                type: 'midi',
                                startBeat: 9.87,
                                endBeat: 13.37,
                                midiOffsetBeats: 1,
                                loopEnabled: true,
                                loopOriginBeat: 5.37,
                                fadeInBeats: 0,
                                fadeOutBeats: 0,
                                gain: 1,
                                color: '#00aaff',
                                locked: false,
                                muted: false,
                            },
                            {
                                id: 'clip-loop-restored',
                                trackId: 'track-1',
                                name: 'Loop restored',
                                type: 'midi',
                                startBeat: 9.87,
                                endBeat: 16.87,
                                midiOffsetBeats: 1,
                                loopEnabled: false,
                                fadeInBeats: 0,
                                fadeOutBeats: 0,
                                gain: 1,
                                color: '#00aaff',
                                locked: false,
                                muted: false,
                            },
                        ],
                    },
                ],
            });
            midiStore.set({
                notesByClipId: {
                    'clip-nudged': [{ id: 'n1', pitch: 60, startBeat: 0.65, duration: 0.5, velocity: 100 }],
                    'clip-loop-end': [{ id: 'n2', pitch: 60, startBeat: -3.35, duration: 0.5, velocity: 100 }],
                    'clip-loop-restored': [{ id: 'n3', pitch: 60, startBeat: -3.35, duration: 0.5, velocity: 100 }],
                },
                ccByClipId: {},
                pitchBendByClipId: {},
            });

            const projected = projectMidiNotesByClipIdThroughRestores([
                { type: 'nudgeClip', payload: { clipId: 'clip-nudged', beats: 5.37 } },
                { type: 'quantizeNotes', payload: { clipId: 'clip-nudged', gridSize: 0.25 } },
                { type: 'trimClipEnd', payload: { clipId: 'clip-loop-end', newEndBeat: 16.87 } },
                { type: 'quantizeNotes', payload: { clipId: 'clip-loop-end', gridSize: 1 } },
                {
                    type: 'restoreClipLoop',
                    payload: {
                        clipId: 'clip-loop-restored',
                        expected: { present: true, enabled: false, loopOriginBeat: null, loopLength: null },
                        replacement: { present: true, enabled: true, loopOriginBeat: 5.37, loopLength: 3.5 },
                    },
                },
                { type: 'quantizeNotes', payload: { clipId: 'clip-loop-restored', gridSize: 1 } },
            ]);

            expect(projected['clip-nudged']?.[0]?.startBeat).toBeCloseTo(0.63, 10);
            expect(projected['clip-loop-end']?.[0]?.startBeat).toBeCloseTo(-3.37, 10);
            expect(projected['clip-loop-restored']?.[0]?.startBeat).toBeCloseTo(-3.37, 10);
        } finally {
            trackStore.set(structuredClone(defaultTrackState));
        }
    });
});
