import { createHandler } from '#/utils/createHandler';

import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { setTrackStoreState } from '../../useCases/setTrackStoreState';

import { isRenameTrackAlternativeSessionEntry } from './isTrackAlternativeSessionEntries';

function findRenameRefusal(action: {
    payload: { trackId: string; alternativeId: string; name: string; expectedName?: string };
}): string | null {
    const { trackId, alternativeId, name, expectedName } = action.payload;
    if (typeof name !== 'string') {
        return 'Alternative name must be a string';
    }
    const state = getTrackStoreState();
    const targetTrack = state?.tracks.find((track) => track.id === trackId);
    if (!targetTrack) {
        return `Track "${trackId}" does not exist`;
    }
    const alternative = targetTrack.alternatives.find((alt) => alt.id === alternativeId);
    if (!alternative) {
        return `Alternative "${alternativeId}" does not exist on track "${trackId}"`;
    }
    if (expectedName !== undefined && alternative.name !== expectedName) {
        return `Alternative "${alternativeId}" name has changed`;
    }
    return null;
}

export const handleRenameTrackAlternative = createHandler<'renameTrackAlternative'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => typeof action.payload.expectedName === 'string',
    validate: (action) => findRenameRefusal(action) === null,
    validationRefusalReason: findRenameRefusal,
    compensationRefusalReason: findRenameRefusal,
    isNoop: (action) => {
        const alternative = getTrackStoreState()
            ?.tracks.find((track) => track.id === action.payload.trackId)
            ?.alternatives.find((alt) => alt.id === action.payload.alternativeId);
        return (
            alternative !== undefined &&
            alternative.name === action.payload.name &&
            (action.payload.expectedName === undefined || alternative.name === action.payload.expectedName)
        );
    },
    execute: (action) => {
        const { trackId, alternativeId, name, expectedName } = action.payload;
        const guarded = expectedName !== undefined;
        const state = getTrackStoreState();
        const targetTrack = state?.tracks.find((track) => track.id === trackId);
        const targetAlt = targetTrack?.alternatives.find((alt) => alt.id === alternativeId);
        if (!state || typeof name !== 'string' || !targetTrack || !targetAlt) {
            return guarded ? { status: 'conflict' } : { status: 'no-write' };
        }
        if (guarded && targetAlt.name !== expectedName) {
            return { status: 'conflict' };
        }

        setTrackStoreState({
            ...state,
            tracks: state.tracks.map((track) => {
                if (track.id !== trackId) {
                    return track;
                }

                return {
                    ...track,
                    alternatives: track.alternatives.map((alt) => (alt.id === alternativeId ? { ...alt, name } : alt)),
                };
            }),
        });
        return { status: 'written' };
    },
    describe: (action) => {
        const prev = getTrackStoreState()
            ?.tracks.find((track) => track.id === action.payload.trackId)
            ?.alternatives.find((alt) => alt.id === action.payload.alternativeId);
        if (!prev || typeof action.payload.name !== 'string') {
            return { label: 'Rename Alternative', inverseAction: null };
        }
        return {
            label: 'Rename Alternative',
            inverseAction: {
                type: 'renameTrackAlternative',
                payload: {
                    trackId: action.payload.trackId,
                    alternativeId: prev.id,
                    name: prev.name,
                    expectedName: action.payload.name,
                },
            },
            redoAction: {
                type: 'renameTrackAlternative',
                payload: {
                    trackId: action.payload.trackId,
                    alternativeId: prev.id,
                    name: action.payload.name,
                    expectedName: prev.name,
                },
            },
        };
    },
    validateSessionEntry: isRenameTrackAlternativeSessionEntry,
    undoable: true,
});
