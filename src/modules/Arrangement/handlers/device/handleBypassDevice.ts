import { createHandler } from '#/utils/createHandler';

import { bypassDevice } from '../../useCases/device/bypassDevice';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

function findDevice(deviceId: string) {
    return getTrackStoreState()
        ?.tracks.flatMap((track) => track.devices)
        .find((device) => device.id === deviceId);
}

export const handleBypassDevice = createHandler<'bypassDevice'>({
    canReportConflict: true,
    execute: (alpha) => {
        if (alpha.payload.expectedBypassed !== undefined) {
            const device = findDevice(alpha.payload.deviceId);
            if (!device || device.bypassed !== alpha.payload.expectedBypassed) {
                return { status: 'conflict' };
            }
        }
        const didWrite = bypassDevice(alpha.payload.deviceId, alpha.payload.bypassed);
        if (!didWrite && alpha.payload.expectedBypassed !== undefined) {
            return { status: 'conflict' };
        }
        return toHandlerExecutionResult(didWrite);
    },
    isNoop: (action) => {
        const device = findDevice(action.payload.deviceId);
        if (action.payload.expectedBypassed !== undefined) {
            if (!device || device.bypassed !== action.payload.expectedBypassed) {
                return false;
            }
        }
        return device?.bypassed === action.payload.bypassed;
    },
    describe: (alpha) => {
        // Re-bypassing an already-bypassed device is a forward no-op, so the
        // inverse restores the captured pre-state instead of negating the
        // payload. The use case forwards both directions to the live engine.
        const prev = findDevice(alpha.payload.deviceId);
        const label = alpha.payload.bypassed ? 'Bypass device' : 'Enable device';
        if (!prev) {
            return { label, inverseAction: null };
        }
        return {
            label,
            inverseAction: {
                type: 'bypassDevice',
                payload: {
                    deviceId: prev.id,
                    bypassed: prev.bypassed,
                    expectedBypassed: alpha.payload.bypassed,
                },
            },
            redoAction: {
                type: 'bypassDevice',
                payload: {
                    deviceId: prev.id,
                    bypassed: alpha.payload.bypassed,
                    expectedBypassed: prev.bypassed,
                },
            },
        };
    },
    undoable: true,
});
