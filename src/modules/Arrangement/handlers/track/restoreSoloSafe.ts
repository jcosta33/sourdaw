import { createHandler } from '#/utils/createHandler';

import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { setSoloSafe } from '../../useCases/toggleTrackState/setSoloSafe';

import { isRestoreSoloSafePayload } from './isSoloSafeSessionEntry';
import { toSoloStateExecutionResult } from './toSoloStateExecutionResult';

export const handleRestoreSoloSafe = createHandler<'restoreSoloSafe'>({
    execute: (action) => {
        const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === action.payload.trackId);
        if (!track || track.kind === 'vca' || track.soloSafe !== action.payload.expected) {
            return { status: 'conflict' };
        }
        return toSoloStateExecutionResult(
            setSoloSafe({
                trackId: track.id,
                soloSafe: action.payload.replacement,
                deferRuntimeEffect: true,
            })
        );
    },
    describe: () => ({ label: 'Restore solo-safe state', inverseAction: null }),
    canReportConflict: true,
    undoable: false,
    validateSessionActionArguments: isRestoreSoloSafePayload,
});
