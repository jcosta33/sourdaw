import { clampDeviceParameterValue, linkedDeviceParameterValues } from '#/modules/Arrangement/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { type ProjectContextDevice } from '../../models/ProjectContext';

import { type MaterializationState } from './MaterializationState';

type Write = Extract<AppAction, { type: 'setDeviceParameter' }>;

function savedValues(device: ProjectContextDevice): Record<string, number> {
    const parameters = (device.parameters ?? []).filter((parameter) => parameter.valuePresent !== false);
    return Object.fromEntries(parameters.map((parameter) => [parameter.id, parameter.value]));
}

/**
 * Within one batch a value the batch writes itself wins over the one another of
 * its writes sets along, in either order: that write keeps what the parameter
 * holds by then, and leaves it alone if somebody else has moved it since.
 */
export function keepBatchWritesOverLinkedValues(write: Write, state: MaterializationState): Write {
    const { deviceId, paramId, value } = write.payload;
    const device = Array.from(state.tracksById.values())
        .flatMap((track) => track.devices)
        .find((candidate) => candidate.id === deviceId);
    if (!device) {
        return write;
    }

    const held = state.heldParameterValues.get(deviceId) ?? savedValues(device);
    const written = state.batchParameterWrites.get(deviceId);
    const clamped = clampDeviceParameterValue({ deviceType: device.type, paramId, value });
    // A parameter left at its saved value sets nothing: what is saved along with it stays.
    const rests = Object.is(held[paramId], clamped);
    const derived = Object.entries(linkedDeviceParameterValues(device.type, paramId, clamped));
    const after = { ...held, [paramId]: clamped };
    const linkedValues: NonNullable<Write['payload']['linkedValues']> = Object.fromEntries(
        derived.map(([linkedId, linkedValue]) => {
            const before = held[linkedId] ?? null;
            const next =
                rests || written?.has(linkedId)
                    ? before
                    : clampDeviceParameterValue({ deviceType: device.type, paramId: linkedId, value: linkedValue });
            if (next !== null) {
                after[linkedId] = next;
            }
            return [linkedId, { value: next, expectedValue: before }];
        })
    );
    state.heldParameterValues.set(deviceId, after);

    if (!derived.some(([linkedId]) => written?.has(linkedId))) {
        return write;
    }
    return { ...write, payload: { ...write.payload, expectedDeviceType: device.type, linkedValues } };
}
