import { readPortablePluginId } from '#/utils/readPortablePluginId';
import { TRACK_MIDI_FX_PARAMETERS } from '#/utils/trackMidiFx/trackMidiFxDevice';

import { migrateStoredDeviceParameterValues } from '../../models/StoredDeviceParameterMigration';
import { type Device, type MidiFxDevice, type Send, type TrackKind } from '../../models/Track';
import { type TrackTemplate } from '../../models/TrackTemplate';

import { storage } from './helpers';

type UnknownRecord = {
    [key: string]: unknown;
};

const TRACK_KINDS = new Set<string>(['audio', 'midi', 'bus', 'master', 'folder']);

function isRecord(value: unknown): value is UnknownRecord {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDictionary(value: unknown): value is UnknownRecord {
    if (!isRecord(value)) {
        return false;
    }
    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function readSidecarEntry(
    entry: unknown,
    devices: Device[],
    seen: ReadonlySet<string>
): NonNullable<TrackTemplate['deviceSidecarStates']>[number] | null {
    if (!isDictionary(entry) || typeof entry.deviceId !== 'string' || seen.has(entry.deviceId)) {
        return null;
    }
    if (!isDictionary(entry.state)) {
        return null;
    }
    if (devices.filter((device) => device.id === entry.deviceId).length !== 1) {
        return null;
    }
    const { version, data } = entry.state;
    if (!isFiniteNumber(version) || !isDictionary(data)) {
        return null;
    }
    return { deviceId: entry.deviceId, state: { version, data } };
}

function readSidecars(value: unknown, devices: Device[]): TrackTemplate['deviceSidecarStates'] | null {
    if (value === undefined) {
        return undefined;
    }
    if (!Array.isArray(value)) {
        return null;
    }

    const sidecars: NonNullable<TrackTemplate['deviceSidecarStates']> = [];
    const seen = new Set<string>();
    for (const entry of value) {
        const sidecar = readSidecarEntry(entry, devices, seen);
        if (sidecar === null) {
            return null;
        }
        seen.add(sidecar.deviceId);
        sidecars.push(sidecar);
    }
    return sidecars;
}

function isTrackKind(value: unknown): value is TrackKind {
    return typeof value === 'string' && TRACK_KINDS.has(value);
}

function validateStoredParameterValues(value: unknown): Record<string, number> | null {
    if (!isRecord(value)) {
        return null;
    }

    const parameters: Record<string, number> = {};

    for (const [parameterId, parameterValue] of Object.entries(value)) {
        if (typeof parameterValue !== 'number' || !Number.isFinite(parameterValue)) {
            return null;
        }

        parameters[parameterId] = parameterValue;
    }

    return parameters;
}

function validateStoredDevice(value: unknown): Device | null {
    if (!isRecord(value)) {
        return null;
    }

    if (
        typeof value.id !== 'string' ||
        typeof value.name !== 'string' ||
        typeof value.type !== 'string' ||
        typeof value.bypassed !== 'boolean'
    ) {
        return null;
    }

    const parameterValues = validateStoredParameterValues(value.parameterValues);
    if (parameterValues === null) {
        return null;
    }

    if (value.externalPluginId !== undefined && typeof value.externalPluginId !== 'string') {
        return null;
    }

    if (value.externalInstanceId !== undefined && typeof value.externalInstanceId !== 'string') {
        return null;
    }

    if (value.externalStateChunk !== undefined && typeof value.externalStateChunk !== 'string') {
        return null;
    }

    // Carried so a template saved from a device with state reloads with it rather
    // than resetting to the module default. Omitted rather than rejected when it is
    // not shaped like a chunk: the state is opaque here, so an unrecognised one must
    // not cost the user the whole template. The projection validates it properly.
    const deviceState = isStoredDeviceState(value.deviceState) ? value.deviceState : undefined;

    // Omitted rather than rejected when malformed, like the state above.
    const externalPluginPortableId = readPortablePluginId(value.externalPluginPortableId);

    return {
        id: value.id,
        name: value.name,
        type: value.type,
        bypassed: value.bypassed,
        // A template is the second place stored device parameters come back
        // from, and it predates a declared-unit change the same way a project
        // does. See `StoredDeviceParameterMigration`.
        parameterValues: migrateStoredDeviceParameterValues(value.type, parameterValues),
        externalPluginId: value.externalPluginId,
        externalInstanceId: value.externalInstanceId,
        externalStateChunk: value.externalStateChunk,
        externalPluginPortableId,
        deviceState,
    };
}

function isStoredDeviceState(value: unknown): value is Device['deviceState'] {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return false;
    }
    const candidate: Record<string, unknown> = { ...value };
    return (
        typeof candidate.version === 'number' &&
        Number.isFinite(candidate.version) &&
        typeof candidate.data === 'object' &&
        candidate.data !== null &&
        !Array.isArray(candidate.data)
    );
}

function validateStoredDevices(value: unknown): Device[] | null {
    if (!Array.isArray(value)) {
        return null;
    }

    const devices: Device[] = [];

    for (const deviceValue of value) {
        const device = validateStoredDevice(deviceValue);
        if (device === null) {
            return null;
        }

        devices.push(device);
    }

    return devices;
}

function validateStoredMidiFx(value: unknown): MidiFxDevice[] | null {
    if (!Array.isArray(value)) {
        return null;
    }
    const effects: MidiFxDevice[] = [];
    for (const effect of value) {
        if (
            !isRecord(effect) ||
            typeof effect.id !== 'string' ||
            typeof effect.name !== 'string' ||
            !isMidiFxType(effect.type) ||
            typeof effect.bypassed !== 'boolean'
        ) {
            return null;
        }
        const parameterValues = validateStoredParameterValues(effect.parameterValues);
        if (parameterValues === null) {
            return null;
        }
        effects.push({
            id: effect.id,
            name: effect.name,
            type: effect.type,
            bypassed: effect.bypassed,
            parameterValues,
        });
    }
    return effects;
}

function isMidiFxType(value: unknown): value is keyof typeof TRACK_MIDI_FX_PARAMETERS {
    return typeof value === 'string' && Object.hasOwn(TRACK_MIDI_FX_PARAMETERS, value);
}

function validateStoredSend(value: unknown): Send | null {
    if (!isRecord(value)) {
        return null;
    }

    if (
        typeof value.busId !== 'string' ||
        typeof value.level !== 'number' ||
        !Number.isFinite(value.level) ||
        typeof value.preFader !== 'boolean'
    ) {
        return null;
    }

    return {
        busId: value.busId,
        level: value.level,
        preFader: value.preFader,
    };
}

function validateStoredSends(value: unknown): Send[] | null {
    if (!Array.isArray(value)) {
        return null;
    }

    const sends: Send[] = [];

    for (const sendValue of value) {
        const send = validateStoredSend(sendValue);
        if (send === null) {
            return null;
        }

        sends.push(send);
    }

    return sends;
}

type StoredTrackTemplateScalars = Pick<
    TrackTemplate,
    'id' | 'name' | 'category' | 'trackKind' | 'gain' | 'pan' | 'color' | 'createdAt'
>;

function parseStoredTrackTemplateScalars(value: UnknownRecord): StoredTrackTemplateScalars | null {
    const { id, name, category, trackKind, gain, pan, color, createdAt } = value;
    if (
        typeof id !== 'string' ||
        typeof name !== 'string' ||
        typeof category !== 'string' ||
        typeof color !== 'string'
    ) {
        return null;
    }
    if (!isTrackKind(trackKind) || !isFiniteNumber(gain) || !isFiniteNumber(pan) || !isFiniteNumber(createdAt)) {
        return null;
    }
    return { id, name, category, trackKind, gain, pan, color, createdAt };
}

function validateStoredTrackTemplate(value: unknown): TrackTemplate | null {
    if (!isRecord(value)) {
        return null;
    }

    const scalars = parseStoredTrackTemplateScalars(value);
    if (scalars === null) {
        return null;
    }

    const devices = validateStoredDevices(value.devices);
    const midiFx = Object.hasOwn(value, 'midiFx') ? validateStoredMidiFx(value.midiFx) : [];
    const sends = validateStoredSends(value.sends);
    if (devices === null || midiFx === null || sends === null) {
        return null;
    }

    const deviceSidecarStates = readSidecars(value.deviceSidecarStates, devices);
    if (deviceSidecarStates === null) {
        return null;
    }

    const template: TrackTemplate = {
        id: scalars.id,
        name: scalars.name,
        category: scalars.category,
        trackKind: scalars.trackKind,
        devices,
        midiFx,
        sends,
        gain: scalars.gain,
        pan: scalars.pan,
        color: scalars.color,
        createdAt: scalars.createdAt,
    };
    if (deviceSidecarStates !== undefined) {
        template.deviceSidecarStates = deviceSidecarStates;
    }
    return template;
}

function validateStoredTrackTemplates(value: unknown): TrackTemplate[] {
    if (!Array.isArray(value)) {
        return [];
    }

    const templates: TrackTemplate[] = [];

    for (const templateValue of value) {
        const template = validateStoredTrackTemplate(templateValue);
        if (template !== null) {
            templates.push(template);
        }
    }

    return templates;
}

export function loadTrackTemplates(): TrackTemplate[] {
    return validateStoredTrackTemplates(storage.get());
}
