import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { addMidiFx } from '../../useCases/device/addMidiFx';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

function ensureMidiFxId(action: Extract<AppAction, { type: 'addMidiFx' }>): string {
    return (
        action.payload.restore?.fx.id ??
        action.payload.fxId ??
        (action.payload.fxId = `midi-fx-${crypto.randomUUID().slice(0, 8)}`)
    );
}

export const handleAddMidiFx = createHandler<'addMidiFx'>({
    validateSessionEntry: ({ action, inverseAction, redoAction }) =>
        action.type === 'addMidiFx' &&
        action.payload.restore === undefined &&
        action.payload.fxId !== undefined &&
        inverseAction?.type === 'removeMidiFx' &&
        inverseAction.payload.trackId === action.payload.trackId &&
        inverseAction.payload.fxId === action.payload.fxId &&
        redoAction === undefined,
    describe: (action) => {
        const fxId = ensureMidiFxId(action);
        const label = action.payload.restore
            ? `Restore ${action.payload.restore.fx.name}`
            : `Add ${action.payload.name ?? action.payload.fxType}`;
        return {
            label,
            inverseAction: {
                type: 'removeMidiFx',
                payload: {
                    trackId: action.payload.trackId,
                    fxId,
                },
            },
        };
    },
    execute: (action) => {
        const fxId = ensureMidiFxId(action);
        let written = false;
        if (action.payload.restore) {
            const { fx, atIndex } = action.payload.restore;
            written = addMidiFx(action.payload.trackId, fx.type, fx.name, {
                fxId: fx.id,
                atIndex,
                bypassed: fx.bypassed,
                parameterValues: fx.parameterValues,
            });
        } else {
            written = addMidiFx(action.payload.trackId, action.payload.fxType, action.payload.name, { fxId });
        }
        return toHandlerExecutionResult(written);
    },
    undoable: true,
});
