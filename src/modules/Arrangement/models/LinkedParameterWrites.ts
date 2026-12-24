import { linkedDeviceParameterValues } from '#/utils/linkedDeviceParameters';

import { clampDeviceParameterValue, findDeviceParameterDefault } from './DeviceParameterLaw';
import { type Device } from './Track';

type LinkedDevice = Readonly<Pick<Device, 'type' | 'parameterValues'>>;

/** What a recorded undo or redo writes for each value set along, and what must be there first. `null` is absent. */
export type LinkedParameterReplay = Readonly<
    Record<string, Readonly<{ value: number | null; expectedValue: number | null }>>
>;

export type LinkedParameterWrite = Readonly<{
    paramId: string;
    /** What the project holds after the write; `null` when the property is absent. */
    saved: number | null;
    /** What the engine holds after the write. */
    engine: number;
}>;

export type LinkedParameterPlan = Readonly<{
    writes: readonly LinkedParameterWrite[];
    /** False when the parameter stays at its saved value, so the project keeps what it has. */
    changesProject: boolean;
}>;

type Input = Readonly<{
    device: LinkedDevice;
    paramId: string;
    /** Already clamped to the parameter's declared range. */
    value: number;
    deleteParameter?: boolean;
    replay?: LinkedParameterReplay;
}>;

function toWrite(device: LinkedDevice, paramId: string, saved: number | null): LinkedParameterWrite[] {
    const engine = saved ?? findDeviceParameterDefault({ deviceType: device.type, paramId });
    return engine === undefined ? [] : [{ paramId, saved, engine }];
}

/**
 * The values that follow one device-parameter write. A recorded replay says
 * them outright. Otherwise a moved parameter derives them, and a parameter
 * resting at its saved value leaves the saved ones in charge: an older project
 * can hold values its parameter would not derive, and it must keep them.
 */
export function planLinkedParameterWrites({
    device,
    paramId,
    value,
    deleteParameter,
    replay,
}: Input): LinkedParameterPlan {
    if (replay) {
        return {
            writes: Object.entries(replay).flatMap(([linkedId, entry]) => toWrite(device, linkedId, entry.value)),
            changesProject: true,
        };
    }

    const derived = Object.entries(linkedDeviceParameterValues(device.type, paramId, value));
    const keepsSaved = deleteParameter === true || Object.is(device.parameterValues[paramId], value);
    if (keepsSaved) {
        return {
            writes: derived.flatMap(([linkedId]) =>
                toWrite(device, linkedId, device.parameterValues[linkedId] ?? null)
            ),
            changesProject: false,
        };
    }

    return {
        writes: derived.flatMap(([linkedId, linkedValue]) =>
            toWrite(
                device,
                linkedId,
                clampDeviceParameterValue({ deviceType: device.type, paramId: linkedId, value: linkedValue })
            )
        ),
        changesProject: derived.length > 0,
    };
}

/** Applies a plan's project half to a parameter map the caller owns. */
export function applyLinkedParameterWrites(parameterValues: Record<string, number>, plan: LinkedParameterPlan): void {
    if (!plan.changesProject) {
        return;
    }
    for (const { paramId, saved } of plan.writes) {
        if (saved === null) {
            delete parameterValues[paramId];
        } else {
            parameterValues[paramId] = saved;
        }
    }
}
