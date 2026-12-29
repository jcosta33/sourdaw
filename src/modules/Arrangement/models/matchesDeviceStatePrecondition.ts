import { type AppAction } from '#/utils/handlerContract';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { type Device } from './Track';

type Action = Extract<AppAction, { type: 'setDeviceState' }>;

export function matchesDeviceStatePrecondition(device: Device | undefined, action: Action): boolean {
    const { precondition, state } = action.payload;
    if (!Object.hasOwn(action.payload, 'precondition')) {
        return true;
    }
    if (
        !device || !isRecord(precondition) || typeof precondition.trackId !== 'string' || !precondition.trackId ||
        !Number.isInteger(precondition.version) || !isRecord(state) || !isRecord(state.data) ||
        state.version !== precondition.version || !Object.hasOwn(precondition, 'before')
    ) {
        return false;
    }
    if (precondition.before === null) {
        return !Object.hasOwn(device, 'deviceState');
    }
    return (
        isRecord(precondition.before) && isRecord(precondition.before.data) &&
        precondition.before.version === precondition.version && valuesEqual(device.deviceState, precondition.before)
    );
}
