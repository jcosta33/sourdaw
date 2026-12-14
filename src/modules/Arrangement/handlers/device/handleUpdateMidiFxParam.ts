import { createHandler } from '#/utils/createHandler';

import { type ArrangementDeviceAppAction } from '../../events/arrangementDeviceAppActions';
import { updateMidiFxParam } from '../../useCases/device/updateMidiFxParam';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

export const handleUpdateMidiFxParam = createHandler<'updateMidiFxParam'>({
    validateSessionEntry: ({ action, inverseAction, redoAction }) =>
        action.type === 'updateMidiFxParam' &&
        action.payload.deleteParameter !== true &&
        inverseAction?.type === 'updateMidiFxParam' &&
        inverseAction.payload.trackId === action.payload.trackId &&
        inverseAction.payload.fxId === action.payload.fxId &&
        inverseAction.payload.paramId === action.payload.paramId &&
        redoAction === undefined,
    isNoop: (action) => {
        const state = getTrackStoreState();
        const track = state?.tracks.find((t) => t.id === action.payload.trackId);
        const fx = track?.midiFx?.find((f) => f.id === action.payload.fxId);
        if (!fx) {
            return true;
        }
        if (action.payload.deleteParameter) {
            return !Object.hasOwn(fx.parameterValues, action.payload.paramId);
        }
        return Object.is(fx.parameterValues[action.payload.paramId], action.payload.value);
    },
    describe: (action) => {
        const state = getTrackStoreState();
        const track = state?.tracks.find((t) => t.id === action.payload.trackId);
        const fx = track?.midiFx?.find((f) => f.id === action.payload.fxId);

        let inverseAction: ArrangementDeviceAppAction | null = null;
        if (fx) {
            const hadParam = Object.hasOwn(fx.parameterValues, action.payload.paramId);
            const prevValue = fx.parameterValues[action.payload.paramId];
            if (hadParam && prevValue !== undefined) {
                inverseAction = {
                    type: 'updateMidiFxParam',
                    payload: {
                        trackId: action.payload.trackId,
                        fxId: fx.id,
                        paramId: action.payload.paramId,
                        value: prevValue,
                    },
                };
            } else {
                inverseAction = {
                    type: 'updateMidiFxParam',
                    payload: {
                        trackId: action.payload.trackId,
                        fxId: fx.id,
                        paramId: action.payload.paramId,
                        value: action.payload.value,
                        deleteParameter: true,
                    },
                };
            }
        }

        const label = `Set ${fx?.name ?? 'MIDI FX'} ${action.payload.paramId}`;
        return { label, inverseAction };
    },
    execute: (action) => {
        const written = updateMidiFxParam(
            action.payload.trackId,
            action.payload.fxId,
            action.payload.paramId,
            action.payload.value,
            { deleteParameter: action.payload.deleteParameter }
        );
        return toHandlerExecutionResult(written);
    },
    undoable: true,
});
