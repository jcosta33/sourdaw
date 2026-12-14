import { createHandler } from '#/utils/createHandler';

import { type ArrangementDeviceAppAction } from '../../events/arrangementDeviceAppActions';
import { bypassMidiFx } from '../../useCases/device/bypassMidiFx';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

export const handleBypassMidiFx = createHandler<'bypassMidiFx'>({
    validateSessionEntry: ({ action, inverseAction, redoAction }) =>
        action.type === 'bypassMidiFx' &&
        inverseAction?.type === 'bypassMidiFx' &&
        inverseAction.payload.trackId === action.payload.trackId &&
        inverseAction.payload.fxId === action.payload.fxId &&
        redoAction === undefined,
    isNoop: (action) => {
        const state = getTrackStoreState();
        const track = state?.tracks.find((t) => t.id === action.payload.trackId);
        const fx = track?.midiFx?.find((f) => f.id === action.payload.fxId);
        return !fx || fx.bypassed === action.payload.bypassed;
    },
    describe: (action) => {
        const state = getTrackStoreState();
        const track = state?.tracks.find((t) => t.id === action.payload.trackId);
        const prev = track?.midiFx?.find((f) => f.id === action.payload.fxId);

        const label = action.payload.bypassed ? 'Bypass MIDI FX' : 'Enable MIDI FX';
        const inverseAction: ArrangementDeviceAppAction | null = prev
            ? {
                  type: 'bypassMidiFx',
                  payload: {
                      trackId: action.payload.trackId,
                      fxId: prev.id,
                      bypassed: prev.bypassed,
                  },
              }
            : null;

        return { label, inverseAction };
    },
    execute: (action) => {
        const written = bypassMidiFx(action.payload.trackId, action.payload.fxId, action.payload.bypassed);
        return toHandlerExecutionResult(written);
    },
    undoable: true,
});
