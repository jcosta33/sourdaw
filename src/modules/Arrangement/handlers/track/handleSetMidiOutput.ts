import { createHandler } from '#/utils/createHandler';

import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { updateTrack } from '../../useCases/updateTrack';

function matchesExpectedMidiOutput(trackId: string, expectedMidiOutputTrackId: string | null | undefined): boolean {
    if (expectedMidiOutputTrackId === undefined) {
        return true;
    }
    const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === trackId);
    return track !== undefined && track.midiOutputTrackId === expectedMidiOutputTrackId;
}

export const handleSetMidiOutput = createHandler<'setMidiOutput'>({
    canReportConflict: true,
    batchExecution: 'singleton',
    canReapplyAfterDivergence: (action) => action.payload.expectedMidiOutputTrackId !== undefined,
    validate: (action) => matchesExpectedMidiOutput(action.payload.trackId, action.payload.expectedMidiOutputTrackId),
    execute: (alpha) => {
        if (!matchesExpectedMidiOutput(alpha.payload.trackId, alpha.payload.expectedMidiOutputTrackId)) {
            return { status: 'conflict' };
        }
        updateTrack(alpha.payload.trackId, (track) => ({
            ...track,
            midiOutputTrackId: alpha.payload.destinationTrackId,
        }));
        return { status: 'written' };
    },
    describe: (alpha) => {
        const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === alpha.payload.trackId);
        return {
            label: 'Set MIDI Output',
            inverseAction: track
                ? {
                      type: 'restoreMidiOutput',
                      payload: {
                          trackId: track.id,
                          expected: alpha.payload.destinationTrackId,
                          replacement: track.midiOutputTrackId,
                      },
                  }
                : null,
            redoAction: track
                ? {
                      type: 'restoreMidiOutput',
                      payload: {
                          trackId: track.id,
                          expected: track.midiOutputTrackId,
                          replacement: alpha.payload.destinationTrackId,
                      },
                  }
                : alpha,
        };
    },
    isNoop: (action) => {
        if (!matchesExpectedMidiOutput(action.payload.trackId, action.payload.expectedMidiOutputTrackId)) {
            return false;
        }
        return (
            getTrackStoreState()?.tracks.find((track) => track.id === action.payload.trackId)?.midiOutputTrackId ===
            action.payload.destinationTrackId
        );
    },
    undoable: true,
});
