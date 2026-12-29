import { type AppAction } from '#/utils/handlerContract';

import { clampDeviceParameterValue, findDeviceParameterDefault } from './DeviceParameterLaw';
import { derivedDeviceParameterValue, linkedDeviceParameterValues } from './LinkedParametersByDeviceType';
import { type Device } from './Track';

type LinkedDevice = Readonly<Pick<Device, 'type' | 'parameterValues'>>;

/**
 * What a recorded undo or redo writes for each value set along, and what it
 * expects to find there. `null` is absent. A value it does not name stays as
 * saved, so an empty replay is what a history recorded without these says. So
 * does a value the project no longer holds as expected: another writer owns it.
 */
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
    /** A preview rests at the default when nothing is saved, so that moves nothing. */
    transient?: boolean;
    siblingPreviews?: ReadonlyMap<string, number>;
    skipLinkedParameters?: boolean;
}>;

function restsAtSavedValue({ device, paramId, value, transient }: Input): boolean {
    const saved = device.parameterValues[paramId];
    if (transient && saved === undefined) {
        return value === findDeviceParameterDefault({ deviceType: device.type, paramId });
    }
    return Object.is(saved, value);
}

/** The value of `paramId` the project holds once the write is done, or once its preview is left. */
function sourceAfterWrite(input: Input, keepsSaved: boolean): number | undefined {
    if (input.deleteParameter) {
        return undefined;
    }
    return keepsSaved ? input.device.parameterValues[input.paramId] : input.value;
}

/** The entry a replay holds for `paramId`, unless another writer has moved that value since. */
function namedEntry(device: LinkedDevice, paramId: string, replay: LinkedParameterReplay | undefined) {
    const entry = replay?.[paramId];
    if (!entry || (device.parameterValues[paramId] ?? null) !== entry.expectedValue) {
        return undefined;
    }
    return entry;
}

function replayedValue(
    device: LinkedDevice,
    paramId: string,
    replay: LinkedParameterReplay | undefined
): number | null {
    const entry = namedEntry(device, paramId, replay);
    if (!entry) {
        return device.parameterValues[paramId] ?? null;
    }
    if (entry.value === null) {
        return null;
    }
    return clampDeviceParameterValue({ deviceType: device.type, paramId, value: entry.value });
}

/**
 * The values that follow one device-parameter write. A recorded replay says
 * them outright. Otherwise a moved parameter derives them, and a parameter
 * resting at its saved value leaves the saved ones in charge: an older project
 * can hold values its parameter would not derive, and it must keep them.
 */
export function planLinkedParameterWrites(input: Input): LinkedParameterPlan {
    if (input.skipLinkedParameters === true) {
        return { writes: [], changesProject: false };
    }
    const { device, paramId, value, replay } = input;
    const derived = Object.entries(linkedDeviceParameterValues(device.type, paramId, value));
    const keepsSaved = input.deleteParameter === true || restsAtSavedValue(input);

    if (replay !== undefined || keepsSaved) {
        let siblingPreviews: ReadonlyMap<string, number> | undefined;
        if (input.transient && replay === undefined) {
            siblingPreviews = input.siblingPreviews;
        }
        const source = sourceAfterWrite(input, keepsSaved);
        const sourceValues: Record<string, number> = source === undefined ? {} : { [paramId]: source };
        const writes = derived.flatMap(([linkedId]) => {
            const saved = replayedValue(device, linkedId, replay);
            const engine =
                siblingPreviews?.get(linkedId) ??
                saved ??
                derivedDeviceParameterValue(device.type, linkedId, sourceValues) ??
                findDeviceParameterDefault({ deviceType: device.type, paramId: linkedId });
            return engine === undefined ? [] : [{ paramId: linkedId, saved, engine }];
        });
        return {
            writes,
            changesProject: derived.some(([linkedId]) => namedEntry(device, linkedId, replay) !== undefined),
        };
    }

    return {
        writes: derived.map(([linkedId, linkedValue]) => {
            const clamped = clampDeviceParameterValue({
                deviceType: device.type,
                paramId: linkedId,
                value: linkedValue,
            });
            return { paramId: linkedId, saved: clamped, engine: clamped };
        }),
        changesProject: derived.length > 0,
    };
}

/**
 * What a write of `paramId` says when it may not move what plays: each value it
 * would set along is saved as it sounds now. Nothing when it sets none.
 */
export function keptLinkedParameterValues(device: LinkedDevice, paramId: string): LinkedParameterReplay | undefined {
    const linkedIds = Object.keys(linkedDeviceParameterValues(device.type, paramId, 0));
    if (linkedIds.length === 0) {
        return undefined;
    }
    return Object.fromEntries(
        linkedIds.map((linkedId) => {
            const saved = replayedValue(device, linkedId, undefined);
            const playing =
                saved ??
                derivedDeviceParameterValue(device.type, linkedId, device.parameterValues) ??
                findDeviceParameterDefault({ deviceType: device.type, paramId: linkedId }) ??
                null;
            return [linkedId, { value: playing, expectedValue: saved }];
        })
    );
}

function isSavedValue(value: unknown): boolean {
    return value === null || Number.isFinite(value);
}

/** A replay arrives from outside, so its shape is checked before anything reads it. */
function isPlainObject(value: unknown): value is object {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function isReplayEntry(entry: unknown): boolean {
    return (
        isPlainObject(entry) &&
        'value' in entry &&
        isSavedValue(entry.value) &&
        'expectedValue' in entry &&
        isSavedValue(entry.expectedValue)
    );
}

/** Whether a replay names only values `paramId` sets on this device, each a number or an absence. */
export function isLinkedParameterReplayFor(deviceType: string, paramId: string, replay: unknown): boolean {
    if (!isPlainObject(replay)) {
        return false;
    }
    const linkedIds = new Set(Object.keys(linkedDeviceParameterValues(deviceType, paramId, 0)));
    return Object.entries(replay).every(([linkedId, entry]) => linkedIds.has(linkedId) && isReplayEntry(entry));
}

/** Values set along belong to one device type, so a write that says them pins it. */
export function pinsTypeOfLinkedValues(
    payload: Readonly<{ expectedDeviceType?: string; linkedValues?: unknown }>
): boolean {
    return payload.linkedValues === undefined || payload.expectedDeviceType !== undefined;
}

/** A write cannot both skip what follows it and say what it writes. */
export function hasContradictoryLinkedWritePolicy(
    payload: Readonly<{ skipLinkedParameters?: boolean; linkedValues?: unknown }>
): boolean {
    return payload.skipLinkedParameters === true && payload.linkedValues !== undefined;
}

/** A prior sibling of a replayed group, projected as its replay will write it. */
export function asRecordedReplay(action: AppAction, replaysRecordedHistory: boolean | undefined): AppAction {
    if (
        !replaysRecordedHistory ||
        action.type !== 'setDeviceParameter' ||
        action.payload.linkedValues !== undefined ||
        action.payload.skipLinkedParameters === true
    ) {
        return action;
    }
    return { ...action, payload: { ...action.payload, linkedValues: {} } };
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
