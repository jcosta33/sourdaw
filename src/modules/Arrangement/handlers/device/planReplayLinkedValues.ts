import { type AppAction } from '#/utils/handlerContract';

import { type LinkedParameterReplay, planLinkedParameterWrites } from '../../models/LinkedParameterWrites';
import { type Device } from '../../models/Track';

type SetDeviceParameterPayload = Extract<AppAction, { type: 'setDeviceParameter' }>['payload'];

type ReplayLinkedValues = Readonly<{
    inverse: { linkedValues: LinkedParameterReplay };
    redo: { linkedValues: LinkedParameterReplay };
}>;

/**
 * The `linkedValues` the undo and the redo of a parameter write carry, or nothing
 * when the write sets nothing along. They restore these values rather than
 * deriving them from the parameter they replay.
 */
export function planReplayLinkedValues(
    previousDevice: Readonly<Pick<Device, 'type' | 'parameterValues'>> | undefined,
    payload: SetDeviceParameterPayload,
    committedValue: number | undefined
): ReplayLinkedValues | undefined {
    if (!previousDevice || committedValue === undefined) {
        return undefined;
    }
    const plan = planLinkedParameterWrites({
        device: previousDevice,
        paramId: payload.paramId,
        value: committedValue,
        deleteParameter: payload.deleteParameter,
        replay: payload.linkedValues,
        skipLinkedParameters: payload.skipLinkedParameters,
    });
    if (!plan.changesProject) {
        return undefined;
    }

    const changes = plan.writes.map(({ paramId, saved }) => ({
        paramId,
        before: previousDevice.parameterValues[paramId] ?? null,
        after: saved,
    }));
    return {
        inverse: {
            linkedValues: Object.fromEntries(
                changes.map(({ paramId, before, after }) => [paramId, { value: before, expectedValue: after }])
            ),
        },
        redo: {
            linkedValues: Object.fromEntries(
                changes.map(({ paramId, before, after }) => [paramId, { value: after, expectedValue: before }])
            ),
        },
    };
}
