import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';
import { validateMidiOutputRoute } from '#/utils/midiOutputRouting';

import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { updateTrack } from '../../useCases/updateTrack';

function matchesExpectedMidiOutput(trackId: string, expectedMidiOutputTrackId: string | null | undefined): boolean {
    if (expectedMidiOutputTrackId === undefined) {
        return true;
    }
    const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === trackId);
    return track !== undefined && track.midiOutputTrackId === expectedMidiOutputTrackId;
}

function isVcaMidiOutputRefused(trackId: string, destinationTrackId: string | null): boolean {
    const tracks = getTrackStoreState()?.tracks;
    if (!tracks) {
        return false;
    }
    const source = tracks.find((candidate) => candidate.id === trackId);
    if (source?.kind === 'vca') {
        return true;
    }
    if (destinationTrackId === null) {
        return false;
    }
    return tracks.find((candidate) => candidate.id === destinationTrackId)?.kind === 'vca';
}

function findRouteRefusal(action: Extract<AppAction, { type: 'setMidiOutput' }>): string | null {
    if (isVcaMidiOutputRefused(action.payload.trackId, action.payload.destinationTrackId)) {
        return null;
    }
    const tracks = getTrackStoreState()?.tracks ?? [];
    const validation = validateMidiOutputRoute({
        sourceTrackId: action.payload.trackId,
        destinationTrackId: action.payload.destinationTrackId,
        tracks,
    });
    return validation.ok ? null : validation.reason;
}

export const handleSetMidiOutput = createHandler<'setMidiOutput'>({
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
        if (isVcaMidiOutputRefused(alpha.payload.trackId, alpha.payload.destinationTrackId)) {
            return { status: 'no-write' };
        }
        const refusal = findRouteRefusal(alpha);
        if (refusal !== null) {
            return { status: 'conflict', reason: refusal };
        }
        updateTrack(alpha.payload.trackId, (candidate) => ({
            ...candidate,
            midiOutputTrackId: alpha.payload.destinationTrackId,
        }));
        return { status: 'written' };
    },
    describe: (alpha) => {
        const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === alpha.payload.trackId);
        if (!track || isVcaMidiOutputRefused(alpha.payload.trackId, alpha.payload.destinationTrackId)) {
            return {
                label: 'Set MIDI Output',
                inverseAction: null,
                redoAction: alpha,
            };
        }
        return {
            label: 'Set MIDI Output',
            inverseAction: {
                type: 'restoreMidiOutput',
                payload: {
                    trackId: track.id,
                    expected: alpha.payload.destinationTrackId,
                    replacement: track.midiOutputTrackId,
                },
            },
            redoAction: {
                type: 'restoreMidiOutput',
                payload: {
                    trackId: track.id,
                    expected: track.midiOutputTrackId,
                    replacement: alpha.payload.destinationTrackId,
                },
            },
        };
    },
    isNoop: (action) => {
        if (!matchesExpectedMidiOutput(action.payload.trackId, action.payload.expectedMidiOutputTrackId)) {
            return false;
        }
        if (isVcaMidiOutputRefused(action.payload.trackId, action.payload.destinationTrackId)) {
            return true;
        }
        if (findRouteRefusal(action) !== null) {
            return false;
        }
        return (
            getTrackStoreState()?.tracks.find((track) => track.id === action.payload.trackId)?.midiOutputTrackId ===
            action.payload.destinationTrackId
        );
    },
    undoable: true,
});
