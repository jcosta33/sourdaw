import { createHandler } from '#/utils/createHandler';
import { validateMidiOutputRoute } from '#/utils/midiOutputRouting';

import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { updateTrack } from '../../useCases/updateTrack';

/**
 * Inverse of `setMidiOutput` and `clearMidiOutput`, guarded against a newer routing
 * change. Only ever dispatched as an inverse or redo action (with `skipUndo`) from the
 * undo engine, so it is not itself undoable.
 */
export const handleRestoreMidiOutput = createHandler<'restoreMidiOutput'>({
    execute: (action) => {
        const tracks = getTrackStoreState()?.tracks ?? [];
        const track = tracks.find((candidate) => candidate.id === action.payload.trackId);
        if (!track || track.midiOutputTrackId !== action.payload.expected) {
            return { status: 'conflict' };
        }
        if (track.midiOutputTrackId === action.payload.replacement) {
            return { status: 'no-write' };
        }
        if (action.payload.replacement !== null) {
            const validation = validateMidiOutputRoute({
                sourceTrackId: track.id,
                destinationTrackId: action.payload.replacement,
                tracks,
            });
            if (!validation.ok) {
                return { status: 'conflict', reason: validation.reason };
            }
        }
        updateTrack(track.id, (candidate) => ({ ...candidate, midiOutputTrackId: action.payload.replacement }));
        return { status: 'written' };
    },
    describe: () => ({ label: 'Restore MIDI output routing', inverseAction: null }),
    isNoop: (action) => {
        const current = getTrackStoreState()?.tracks.find(
            (track) => track.id === action.payload.trackId
        )?.midiOutputTrackId;
        return current === action.payload.expected && current === action.payload.replacement;
    },
    undoable: false,
});
