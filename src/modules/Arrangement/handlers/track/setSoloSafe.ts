import { createHandler } from '#/utils/createHandler';

import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { setSoloSafe } from '../../useCases/toggleTrackState/setSoloSafe';

import { isSetSoloSafeSessionEntry } from './isSoloSafeSessionEntry';
import { toSoloStateExecutionResult } from './toSoloStateExecutionResult';

export const handleSetSoloSafe = createHandler<'setSoloSafe'>({
    execute: (action) => {
        return toSoloStateExecutionResult(
            setSoloSafe({
                trackId: action.payload.trackId,
                soloSafe: action.payload.soloSafe,
                deferRuntimeEffect: true,
            })
        );
    },
    describe: (action) => {
        const label = action.payload.soloSafe ? 'Enable solo safe' : 'Disable solo safe';
        const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === action.payload.trackId);
        if (!track || track.kind === 'vca') {
            return { label, inverseAction: null, redoAction: action };
        }
        return {
            label,
            inverseAction: {
                type: 'restoreSoloSafe',
                payload: {
                    trackId: track.id,
                    expected: action.payload.soloSafe,
                    replacement: track.soloSafe,
                },
            },
            redoAction: {
                type: 'restoreSoloSafe',
                payload: {
                    trackId: track.id,
                    expected: track.soloSafe,
                    replacement: action.payload.soloSafe,
                },
            },
        };
    },
    isNoop: (action) => {
        const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === action.payload.trackId);
        return Boolean(track && (track.kind === 'vca' || track.soloSafe === action.payload.soloSafe));
    },
    undoable: true,
    validateSessionEntry: isSetSoloSafeSessionEntry,
});
