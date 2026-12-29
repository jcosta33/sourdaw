import {
    type AutomationMode,
    type Clip,
    type FreezeState,
    type InputMonitoring,
    type MidiFxDevice,
    type TrackKind,
} from '../models/Track';

export type PlainObject = {
    [key: string]: unknown;
};

export type GetOwnValueInput = {
    value: object;
    key: string;
};

export type OwnValue = { found: true; value: unknown } | { found: false };

export function is_plain_object(value: unknown): value is PlainObject {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function is_not_null<TValue>(value: TValue | null): value is TValue {
    return value !== null;
}

export function get_own_value(input: GetOwnValueInput): OwnValue {
    const descriptor = Object.getOwnPropertyDescriptor(input.value, input.key);
    if (!descriptor) {
        return { found: false };
    }

    if (!('value' in descriptor)) {
        return { found: true, value: undefined };
    }

    return { found: true, value: descriptor.value };
}

export function is_finite_number(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

export function is_track_kind(value: unknown): value is TrackKind {
    return typeof value === 'string' && ['audio', 'midi', 'bus', 'master', 'folder', 'vca'].includes(value);
}

export function is_input_monitoring(value: unknown): value is InputMonitoring {
    return value === 'auto' || value === 'on' || value === 'off';
}

export function is_automation_mode(value: unknown): value is AutomationMode {
    return value === 'read' || value === 'write' || value === 'touch' || value === 'latch' || value === 'off';
}

export function is_midi_fx_type(value: unknown): value is MidiFxDevice['type'] {
    return value === 'arp' || value === 'velocity' || value === 'probability';
}

export function is_freeze_status(value: unknown): value is FreezeState['status'] {
    return value === 'unfrozen' || value === 'freezing' || value === 'frozen' || value === 'stale' || value === 'error';
}

export function is_clip_type(value: unknown): value is Clip['type'] {
    return value === 'audio' || value === 'midi';
}

export function is_stretch_mode(value: unknown): value is NonNullable<Clip['stretchMode']> {
    return value === 'off' || value === 'repitch' || value === 'timestretch';
}

export function is_follow_action(value: unknown): value is NonNullable<Clip['followAction']> {
    return (
        value === 'stop' ||
        value === 'play_next' ||
        value === 'play_previous' ||
        value === 'play_random' ||
        value === 'play_first' ||
        value === 'play_last'
    );
}

export function is_string_or_null(value: unknown): value is string | null {
    return value === null || typeof value === 'string';
}
