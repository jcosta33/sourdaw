import { readPortablePluginId } from '#/utils/readPortablePluginId';

import { migrateStoredDeviceParameterValues } from '../models/StoredDeviceParameterMigration';
import {
    type Device,
    type DeviceStateChunk,
    type DeviceStateValue,
    type FreezeState,
    type MidiFxDevice,
    type Send,
    type TrackAlternative,
} from '../models/Track';

import { normalize_clip_array } from './trackClipSnapshot';
import {
    is_finite_number,
    is_freeze_status,
    is_midi_fx_type,
    is_not_null,
    is_plain_object,
    type PlainObject,
} from './trackValueValidation';

function normalize_parameter_values(value: unknown): MidiFxDevice['parameterValues'] {
    if (!is_plain_object(value)) {
        return {};
    }

    const parameter_values: MidiFxDevice['parameterValues'] = {};
    for (const [key, parameter_value] of Object.entries(value)) {
        if (is_finite_number(parameter_value)) {
            parameter_values[key] = parameter_value;
        }
    }

    return parameter_values;
}

function normalize_device(value: unknown): Device | null {
    if (!is_plain_object(value)) {
        return null;
    }

    if (typeof value.id !== 'string' || typeof value.name !== 'string' || typeof value.type !== 'string') {
        return null;
    }

    const device: Device = {
        id: value.id,
        name: value.name,
        type: value.type,
        bypassed: typeof value.bypassed === 'boolean' ? value.bypassed : false,
        // Read stored values before anything clamps them: a parameter whose
        // declared unit changed holds values the current range would pin to its
        // minimum. See `StoredDeviceParameterMigration`.
        parameterValues: migrateStoredDeviceParameterValues(
            value.type,
            normalize_parameter_values(value.parameterValues)
        ),
    };

    if (typeof value.externalPluginId === 'string') {
        device.externalPluginId = value.externalPluginId;
    }
    if (typeof value.externalInstanceId === 'string') {
        device.externalInstanceId = value.externalInstanceId;
    }
    if (typeof value.externalStateChunk === 'string') {
        device.externalStateChunk = value.externalStateChunk;
    }
    const portablePluginId = readPortablePluginId(value.externalPluginPortableId);
    if (portablePluginId !== undefined) {
        device.externalPluginPortableId = portablePluginId;
    }
    const device_state = normalize_device_state(value.deviceState);
    if (device_state) {
        device.deviceState = device_state;
    }

    return device;
}

/**
 * Keep only values Automerge can actually store and merge. A chunk arriving from a
 * hand-edited file, a foreign peer or an older build can carry anything; anything
 * this returns null for is dropped from the chunk rather than persisted as garbage.
 */
function normalize_device_state_value(value: unknown): DeviceStateValue | null {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') {
        return value;
    }
    // Non-finite numbers are the reason this is not a plain `typeof` check: NaN and
    // Infinity survive an Automerge write but not the JSON round-trip the `.sourdaw`
    // snapshot takes, so a kit holding one would reload as `null` and read as a
    // structurally valid chunk carrying a value no device can use.
    if (is_finite_number(value)) {
        return value;
    }
    if (Array.isArray(value)) {
        return value.map(normalize_device_state_value).filter(is_not_null);
    }
    if (is_plain_object(value)) {
        return normalize_device_state_record(value);
    }
    return null;
}

function normalize_device_state_record(value: PlainObject): { [key: string]: DeviceStateValue } {
    const record: { [key: string]: DeviceStateValue } = {};
    for (const [key, entry] of Object.entries(value)) {
        const normalized = normalize_device_state_value(entry);
        if (normalized !== null || entry === null) {
            record[key] = normalized;
        }
    }
    return record;
}

/**
 * Project a device-state chunk, or null when the slot holds something that is not
 * one.
 *
 * Disposition follows `normalize_freeze_state`: a malformed chunk costs the device
 * its state and nothing more. The device, its track and the rest of the project all
 * still load, and the owning module falls back to its own default — the same outcome
 * as a device that never wrote state. Rejecting the track or the document here would
 * turn one junk scalar written by one build into an unopenable project.
 *
 * `version` is required because it is the only thing that lets a future reader tell
 * a payload it understands from one it does not. A chunk without a finite version is
 * not an old chunk, it is an unidentifiable one, so it is dropped rather than
 * assigned a version it never claimed.
 */
function normalize_device_state(value: unknown): DeviceStateChunk | null {
    if (!is_plain_object(value) || !is_finite_number(value.version)) {
        return null;
    }
    if (!is_plain_object(value.data)) {
        return null;
    }

    return {
        version: value.version,
        data: normalize_device_state_record(value.data),
    };
}

export function normalize_device_array(value: unknown): Device[] | null {
    if (!Array.isArray(value)) {
        return null;
    }

    return value.map(normalize_device).filter(is_not_null);
}

function normalize_send(value: unknown): Send | null {
    if (!is_plain_object(value)) {
        return null;
    }

    if (typeof value.busId !== 'string') {
        return null;
    }

    return {
        busId: value.busId,
        level: is_finite_number(value.level) ? value.level : 0,
        preFader: typeof value.preFader === 'boolean' ? value.preFader : false,
    };
}

export function normalize_send_array(value: unknown): Send[] | null {
    if (!Array.isArray(value)) {
        return null;
    }

    return value.map(normalize_send).filter(is_not_null);
}

function default_midi_fx_name(type: MidiFxDevice['type']): string {
    return type.charAt(0).toUpperCase() + type.slice(1);
}

function normalize_midi_fx_device(value: unknown): MidiFxDevice | null {
    if (!is_plain_object(value)) {
        return null;
    }

    if (typeof value.id !== 'string' || !is_midi_fx_type(value.type)) {
        return null;
    }

    return {
        id: value.id,
        type: value.type,
        name: typeof value.name === 'string' ? value.name : default_midi_fx_name(value.type),
        bypassed: typeof value.bypassed === 'boolean' ? value.bypassed : false,
        parameterValues: normalize_parameter_values(value.parameterValues),
    };
}

export function normalize_midi_fx_array(value: unknown): MidiFxDevice[] | null {
    if (!Array.isArray(value)) {
        return null;
    }

    return value.map(normalize_midi_fx_device).filter(is_not_null);
}

function normalize_track_alternative(value: unknown): TrackAlternative | null {
    if (!is_plain_object(value)) {
        return null;
    }

    if (typeof value.id !== 'string' || typeof value.name !== 'string') {
        return null;
    }

    return {
        id: value.id,
        name: value.name,
        clips: normalize_clip_array(value.clips) ?? [],
    };
}

export function normalize_track_alternative_array(value: unknown): TrackAlternative[] | null {
    if (!Array.isArray(value)) {
        return null;
    }

    return value.map(normalize_track_alternative).filter(is_not_null);
}

function normalize_render_settings(raw: unknown): FreezeState['renderSettings'] | undefined {
    if (!is_plain_object(raw)) {
        return undefined;
    }
    if (
        !is_finite_number(raw.sampleRate) ||
        !is_finite_number(raw.bitDepth) ||
        !is_finite_number(raw.channelCount) ||
        !is_finite_number(raw.tailLengthSeconds)
    ) {
        return undefined;
    }
    const render_settings: NonNullable<FreezeState['renderSettings']> = {
        sampleRate: raw.sampleRate,
        bitDepth: raw.bitDepth,
        channelCount: raw.channelCount,
        tailLengthSeconds: raw.tailLengthSeconds,
    };
    // Optional: absent identifies pre-field legacy buffers (version 0).
    if (is_finite_number(raw.bakeVersion)) {
        render_settings.bakeVersion = raw.bakeVersion;
    }
    if (is_finite_number(raw.printedLatencySeconds) && raw.printedLatencySeconds >= 0) {
        render_settings.printedLatencySeconds = raw.printedLatencySeconds;
    }
    return render_settings;
}

function apply_freeze_string_fields(value: PlainObject, freeze_state: FreezeState): void {
    if (typeof value.freezeId === 'string') {
        freeze_state.freezeId = value.freezeId;
    }
    if (typeof value.frozenBufferId === 'string') {
        freeze_state.frozenBufferId = value.frozenBufferId;
    }
    if (typeof value.frozenAudioHash === 'string') {
        freeze_state.frozenAudioHash = value.frozenAudioHash;
    }
    if (typeof value.sourceContentHash === 'string') {
        freeze_state.sourceContentHash = value.sourceContentHash;
    }
    if (typeof value.deviceChainHash === 'string') {
        freeze_state.deviceChainHash = value.deviceChainHash;
    }
}

function apply_freeze_progress_fields(value: PlainObject, freeze_state: FreezeState): void {
    if (is_finite_number(value.renderProgress)) {
        freeze_state.renderProgress = value.renderProgress;
    }
    if (typeof value.errorMessage === 'string') {
        freeze_state.errorMessage = value.errorMessage;
    }
    if (is_finite_number(value.renderedAt)) {
        freeze_state.renderedAt = value.renderedAt;
    }
    // Baked plugin-delay figure matching the buffer's content; absent falls back to
    // the live chain for pre-field freezes. Reject negative values, which would push
    // `startTime` before `now` and silently skip playback once elapsed exceeds duration.
    if (is_finite_number(value.compensationSeconds) && value.compensationSeconds >= 0) {
        freeze_state.compensationSeconds = value.compensationSeconds;
    }
}

export function normalize_freeze_state(value: unknown): FreezeState | null {
    if (!is_plain_object(value) || !is_freeze_status(value.status)) {
        return null;
    }

    const freeze_state: FreezeState = {
        status: value.status,
    };

    apply_freeze_string_fields(value, freeze_state);
    apply_freeze_progress_fields(value, freeze_state);
    const render_settings = normalize_render_settings(value.renderSettings);
    if (render_settings !== undefined) {
        freeze_state.renderSettings = render_settings;
    }

    return freeze_state;
}
