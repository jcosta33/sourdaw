import { createHandler } from '#/utils/createHandler';

import { type ArrangementDeviceAppAction } from '../../events/arrangementDeviceAppActions';
import { removeMidiFx } from '../../useCases/device/removeMidiFx';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

export const handleRemoveMidiFx = createHandler<'removeMidiFx'>({
    validateSessionEntry: ({ action, inverseAction, redoAction }) =>
        action.type === 'removeMidiFx' &&
        inverseAction?.type === 'addMidiFx' &&
        inverseAction.payload.trackId === action.payload.trackId &&
        inverseAction.payload.fxId === action.payload.fxId &&
        inverseAction.payload.restore !== undefined &&
        inverseAction.payload.restore.fx.id === action.payload.fxId &&
        Number.isSafeInteger(inverseAction.payload.restore.atIndex) &&
        inverseAction.payload.restore.atIndex >= 0 &&
        redoAction === undefined,
    isNoop: (action) => {
        const state = getTrackStoreState();
        const track = state?.tracks.find((t) => t.id === action.payload.trackId);
        return !track || !track.midiFx?.some((fx) => fx.id === action.payload.fxId);
    },
    describe: (action) => {
        const state = getTrackStoreState();
        const track = state?.tracks.find((t) => t.id === action.payload.trackId);
        const fxList = track?.midiFx ?? [];
        const atIndex = fxList.findIndex((fx) => fx.id === action.payload.fxId);
        const fx = atIndex >= 0 ? fxList[atIndex] : undefined;

        const label = fx ? `Remove ${fx.name}` : 'Remove MIDI FX';
        const inverseAction: ArrangementDeviceAppAction | null = fx
            ? {
                  type: 'addMidiFx',
                  payload: {
                      trackId: action.payload.trackId,
                      fxType: fx.type,
                      name: fx.name,
                      fxId: fx.id,
                      restore: {
                          fx: structuredClone(fx),
                          atIndex,
                      },
                  },
              }
            : null;

        return { label, inverseAction };
    },
    execute: (action) => {
        const written = removeMidiFx(action.payload.trackId, action.payload.fxId);
        return toHandlerExecutionResult(written);
    },
    undoable: true,
});
