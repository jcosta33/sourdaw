import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { updateTrack } from '../../useCases/updateTrack';

function matchesExpectedMidiOutput(trackId: string, expectedMidiOutputTrackId: string | null | undefined): boolean {
    if (expectedMidiOutputTrackId === undefined) {
        return true;
    }
    const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === trackId);
    return track !== undefined && track.midiOutputTrackId === expectedMidiOutputTrackId;
}

function findRouteRefusal(action: Extract<AppAction, { type: 'clearMidiOutput' }>): string | null {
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
    canReportConflict: true,
    batchExecution: 'singleton',
    canReapplyAfterDivergence: (action) => action.payload.expectedMidiOutputTrackId !== undefined,
    validate: (action) =>
        matchesExpectedMidiOutput(action.payload.trackId, action.payload.expectedMidiOutputTrackId) &&
        findRouteRefusal(action) === null,
    validationRefusalReason: (action) => {
        if (!matchesExpectedMidiOutput(action.payload.trackId, action.payload.expectedMidiOutputTrackId)) {
            return null;
        }
        return findRouteRefusal(action);
    },
    execute: (alpha) => {
        if (!matchesExpectedMidiOutput(alpha.payload.trackId, alpha.payload.expectedMidiOutputTrackId)) {
            return { status: 'conflict' };
        }
        const refusal = findRouteRefusal(alpha);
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
    isNoop: (action) => {
        if (!matchesExpectedMidiOutput(action.payload.trackId, action.payload.expectedMidiOutputTrackId)) {
            return false;
        }
        if (findRouteRefusal(action) !== null) {
            return false;
        }
        return (
            getTrackStoreState()?.tracks.find((track) => track.id === action.payload.trackId)?.midiOutputTrackId ===
            null
        );
    },
    undoable: true,
});
