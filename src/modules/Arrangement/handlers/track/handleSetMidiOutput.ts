import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';
import { validateMidiOutputRoute } from '#/utils/midiOutputRouting';

import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { updateTrack } from '../../useCases/updateTrack';

function findRefusal(action: Extract<AppAction, { type: 'setMidiOutput' }>): string | null {
    const tracks = getTrackStoreState()?.tracks ?? [];
    const validation = validateMidiOutputRoute({
        sourceTrackId: action.payload.trackId,
        destinationTrackId: action.payload.destinationTrackId,
        tracks,
    });
    return validation.ok ? null : validation.reason;
}

export const handleSetMidiOutput = createHandler<'setMidiOutput'>({
    batchExecution: 'singleton',
    execute: (alpha) => {
        const refusal = findRefusal(alpha);
        if (refusal !== null) {
            return { status: 'conflict', reason: refusal };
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
    validate: (action) => findRefusal(action) === null,
    validationRefusalReason: (action) => findRefusal(action),
    isNoop: (action) =>
        findRefusal(action) === null &&
        getTrackStoreState()?.tracks.find((track) => track.id === action.payload.trackId)?.midiOutputTrackId ===
            action.payload.destinationTrackId,
    undoable: true,
});
