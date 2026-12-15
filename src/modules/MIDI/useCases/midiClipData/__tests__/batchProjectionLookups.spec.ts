import { describe, expect, it } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';

import { classifyMidiReplayProducer } from '../../midiNoteTransforms/classifyMidiReplayProducer';
import { projectMidiClipDataThroughRestores } from '../projectMidiClipDataThroughRestores';
import { projectMidiSnapshotThroughAction } from '../projectMidiSnapshotThroughAction';
import { readRestoredMidiOwnerIds } from '../readRestoredMidiOwnerIds';

// An action none of the MIDI lookups lists: each one must give it its stated default.
const unlisted: AppAction = { type: 'togglePlayback' };
const snapshot = {
    notes: { present: true, value: [{ id: 'n' }] },
    controlChanges: { present: false, value: [] },
    pitchBends: { present: false, value: [] },
};

describe('MIDI batch projection lookups for an unlisted action', () => {
    it('classifies it as producing neither a clip nor a track', () => {
        expect(classifyMidiReplayProducer(unlisted)).toEqual({ kind: 'none' });
    });

    it('classifies a clip and a track producer', () => {
        const clip: AppAction = {
            type: 'addClip',
            payload: { id: 'c', trackId: 't', name: 'Clip', type: 'midi', startBeat: 0, endBeat: 1 },
        };
        const track: AppAction = { type: 'addTrack', payload: { id: 't', kind: 'midi' } };

        expect(classifyMidiReplayProducer(clip)).toEqual({ kind: 'clip', action: clip });
        expect(classifyMidiReplayProducer(track)).toEqual({ kind: 'track', action: track });
    });

    it('leaves the clip snapshot as it was', () => {
        expect(projectMidiSnapshotThroughAction(unlisted, 'clip', snapshot)).toBe(snapshot);
    });

    it('restores no owner ids', () => {
        expect(readRestoredMidiOwnerIds(unlisted)).toEqual([]);
    });

    it('restores no controller buckets', () => {
        const before = projectMidiClipDataThroughRestores([]);

        expect(projectMidiClipDataThroughRestores([unlisted])).toEqual(before);
    });

    it('projects appendOverdubControllers onto absent and existing buckets while deduplicating ids', () => {
        const existingNote = { id: 'n-1', pitch: 60, startBeat: 0, duration: 1, velocity: 100 };
        const addedNote = { id: 'n-2', pitch: 64, startBeat: 1, duration: 1, velocity: 90 };
        const addedCc = { id: 'cc-1', controller: 1, value: 64, beat: 1, channel: 0 };
        const addedBend = { id: 'pb-1', value: 1024, beat: 1, channel: 0 };

        const action: AppAction = {
            type: 'appendOverdubControllers',
            payload: {
                clips: [
                    {
                        clipId: 'clip',
                        notes: [existingNote, addedNote],
                        cc: [addedCc],
                        pitchBend: [addedBend],
                    },
                ],
            },
        };

        const fromExisting = projectMidiSnapshotThroughAction(action, 'clip', {
            notes: { present: true, value: [existingNote] },
            controlChanges: { present: false, value: [] },
            pitchBends: { present: false, value: [] },
        });
        expect(fromExisting).toEqual({
            notes: { present: true, value: [existingNote, addedNote] },
            controlChanges: { present: true, value: [addedCc] },
            pitchBends: { present: true, value: [addedBend] },
        });

        const fromAbsent = projectMidiSnapshotThroughAction(action, 'clip', {
            notes: { present: false, value: [] },
            controlChanges: { present: false, value: [] },
            pitchBends: { present: false, value: [] },
        });
        expect(fromAbsent).toEqual({
            notes: { present: true, value: [existingNote, addedNote] },
            controlChanges: { present: true, value: [addedCc] },
            pitchBends: { present: true, value: [addedBend] },
        });
    });

    it('projects removeOverdubControllers by id while honoring listExisted flags', () => {
        const keptNote = { id: 'n-1' };
        const removedNote = { id: 'n-2' };
        const removedCc = { id: 'cc-1' };
        const removedBend = { id: 'pb-1' };
        const initialSnapshot = {
            notes: { present: true, value: [keptNote, removedNote] },
            controlChanges: { present: true, value: [removedCc] },
            pitchBends: { present: true, value: [removedBend] },
        };

        const dropCreatedBuckets = projectMidiSnapshotThroughAction(
            {
                type: 'removeOverdubControllers',
                payload: {
                    clips: [
                        {
                            clipId: 'clip',
                            noteIds: ['n-2'],
                            notesListExisted: false,
                            ccIds: ['cc-1'],
                            ccListExisted: false,
                            pitchBendIds: ['pb-1'],
                            pitchBendListExisted: true,
                        },
                    ],
                },
            },
            'clip',
            initialSnapshot
        );
        expect(dropCreatedBuckets).toEqual({
            notes: { present: true, value: [keptNote] },
            controlChanges: { present: false, value: [] },
            pitchBends: { present: true, value: [] },
        });

        const dropEmptyNotesList = projectMidiSnapshotThroughAction(
            {
                type: 'removeOverdubControllers',
                payload: {
                    clips: [
                        {
                            clipId: 'clip',
                            noteIds: ['n-1', 'n-2'],
                            notesListExisted: false,
                            ccIds: [],
                            ccListExisted: true,
                            pitchBendIds: [],
                            pitchBendListExisted: true,
                        },
                    ],
                },
            },
            'clip',
            initialSnapshot
        );
        expect(dropEmptyNotesList.notes).toEqual({ present: false, value: [] });

        const keepEmptyNotesList = projectMidiSnapshotThroughAction(
            {
                type: 'removeOverdubControllers',
                payload: {
                    clips: [
                        {
                            clipId: 'clip',
                            noteIds: ['n-1', 'n-2'],
                            notesListExisted: true,
                            ccIds: [],
                            ccListExisted: true,
                            pitchBendIds: [],
                            pitchBendListExisted: true,
                        },
                    ],
                },
            },
            'clip',
            initialSnapshot
        );
        expect(keepEmptyNotesList.notes).toEqual({ present: true, value: [] });
    });
});
