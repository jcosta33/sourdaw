import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { updateTrack } from '../../useCases/updateTrack';

function findRefusal(action: Extract<AppAction, { type: 'clearMidiOutput' }>): string | null {
    const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === action.payload.trackId);
    if (!track) {
        return `Track "${action.payload.trackId}" was not found`;
    }
    if (track.kind !== 'midi') {
        return `Track "${action.payload.trackId}" cannot send MIDI`;
    }
    return null;
}

export const handleClearMidiOutput = createHandler<'clearMidiOutput'>({
    batchExecution: 'singleton',
    execute: (alpha) => {
        const refusal = findRefusal(alpha);
        if (refusal !== null) {
            return { status: 'conflict', reason: refusal };
        }
        updateTrack(alpha.payload.trackId, (track) => ({ ...track, midiOutputTrackId: null }));
        return { status: 'written' };
    },
    describe: (alpha) => {
        const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === alpha.payload.trackId);
        return {
            label: 'Clear MIDI Output',
            inverseAction: track
                ? {
                      type: 'restoreMidiOutput',
                      payload: {
                          trackId: track.id,
                          // Guard on the cleared route, not just on the prior
                          // destination: a route set again between the clear and the
                          // undo must conflict rather than be overwritten.
                          expected: null,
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
                          replacement: null,
                      },
                  }
                : alpha,
        };
    },
    validate: (action) => findRefusal(action) === null,
    validationRefusalReason: (action) => findRefusal(action),
    isNoop: (action) =>
        findRefusal(action) === null &&
        getTrackStoreState()?.tracks.find((track) => track.id === action.payload.trackId)?.midiOutputTrackId === null,
    undoable: true,
});
