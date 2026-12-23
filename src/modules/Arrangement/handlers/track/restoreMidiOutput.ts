import { createHandler } from '#/utils/createHandler';

import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { updateTrack } from '../../useCases/updateTrack';

import { readPlannedDisplayTrack } from './readPlannedDisplayTrack';

/**
 * Inverse of `setMidiOutput` and `clearMidiOutput`, guarded against a newer routing
 * change. Only ever dispatched as an inverse or redo action (with `skipUndo`) from the
 * undo engine, so it is not itself undoable.
 */
export const handleRestoreMidiOutput = createHandler<'restoreMidiOutput'>({
    canReportConflict: true,
    canReapplyAfterDivergence: () => true,
    validate: (action, context) => {
        const track = readPlannedDisplayTrack(action.payload.trackId, context);
        if (track === null) {
            return false;
        }
        let plannedMidiOutputTrackId = track.midiOutputTrackId;
        for (const prior of context.actions.slice(0, context.actionIndex)) {
            if (prior.type === 'setMidiOutput' && prior.payload.trackId === action.payload.trackId) {
                plannedMidiOutputTrackId = prior.payload.destinationTrackId;
            } else if (prior.type === 'clearMidiOutput' && prior.payload.trackId === action.payload.trackId) {
                plannedMidiOutputTrackId = null;
            } else if (prior.type === 'restoreMidiOutput' && prior.payload.trackId === action.payload.trackId) {
                plannedMidiOutputTrackId = prior.payload.replacement;
            }
        }
        return plannedMidiOutputTrackId === action.payload.expected;
    },
    execute: (action) => {
        const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === action.payload.trackId);
        if (!track || track.midiOutputTrackId !== action.payload.expected) {
            return { status: 'conflict' };
        }
        if (track.midiOutputTrackId === action.payload.replacement) {
            return { status: 'no-write' };
        }
        updateTrack(track.id, (candidate) => ({ ...candidate, midiOutputTrackId: action.payload.replacement }));
        return { status: 'written' };
    },
    describe: () => ({ label: 'Restore MIDI output routing', inverseAction: null }),
    isNoop: (action) => {
        const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === action.payload.trackId);
        return (
            track !== undefined &&
            track.midiOutputTrackId === action.payload.expected &&
            track.midiOutputTrackId === action.payload.replacement
        );
    },
    undoable: false,
});
