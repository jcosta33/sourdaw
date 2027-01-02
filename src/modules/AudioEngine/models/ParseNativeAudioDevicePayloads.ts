import {
    type NativeAudioBufferStatus,
    type NativeAudioDeviceDescriptor,
    type NativeAudioDeviceInventory,
    type NativeAudioDeviceStatus,
    type NativeClockDriftWarning,
    type NativeOutputDeviceFallbackNotice,
    type NativeOutputFallbackReason,
    type NativeReconfigureBufferOutcome,
    type NativeReconfigureBufferResult,
    type NativeReconfigureDeviceOutcome,
    type NativeReconfigureDeviceResult,
    type NativeReconfigureSampleRateOutcome,
    type NativeReconfigureSampleRateResult,
    type NativeRequestedAudioDevice,
} from './NativeAudioDeviceSettings';

const FALLBACK_REASONS: readonly NativeOutputFallbackReason[] = ['device-missing', 'open-failed'];
const BUFFER_OUTCOMES: readonly NativeReconfigureBufferOutcome[] = [
    'applied',
    'unchanged',
    'refused-while-recording',
    'invalid-buffer-size',
];
const DEVICE_OUTCOMES: readonly NativeReconfigureDeviceOutcome[] = [
    'applied',
    'unchanged',
    'refused-while-recording',
    'invalid-device-id',
];
const SAMPLE_RATE_OUTCOMES: readonly NativeReconfigureSampleRateOutcome[] = [
    'applied',
    'unchanged',
    'refused-while-recording',
    'invalid-sample-rate',
];

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireRecord(value: unknown, context: string): Record<string, unknown> {
    if (!isRecord(value)) {
        throw new Error(`[AudioEngine] invalid ${context} payload`);
    }
    return value;
}

function requireString(value: unknown, field: string): string {
    if (typeof value !== 'string') {
        throw new Error(`[AudioEngine] invalid ${field}: expected string`);
    }
    return value;
}

function readNullableString(value: unknown, field: string): string | null {
    if (value === null || value === undefined) {
        return null;
    }
    return requireString(value, field);
}

function requireBoolean(value: unknown, field: string): boolean {
    if (typeof value !== 'boolean') {
        throw new Error(`[AudioEngine] invalid ${field}: expected boolean`);
    }
    return value;
}

function requireFiniteNumber(value: unknown, field: string): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Error(`[AudioEngine] invalid ${field}: expected finite number`);
    }
    return value;
}

function readNullableNumber(value: unknown, field: string): number | null {
    if (value === null || value === undefined) {
        return null;
    }
    return requireFiniteNumber(value, field);
}

function readStringArray(value: unknown, field: string): string[] {
    if (!Array.isArray(value)) {
        throw new Error(`[AudioEngine] invalid ${field}: expected array`);
    }
    const items: string[] = [];
    for (const entry of value) {
        items.push(requireString(entry, `${field}[]`));
    }
    return items;
}

function readNumberArray(value: unknown, field: string): number[] {
    if (!Array.isArray(value)) {
        throw new Error(`[AudioEngine] invalid ${field}: expected array`);
    }
    const items: number[] = [];
    for (const entry of value) {
        items.push(requireFiniteNumber(entry, `${field}[]`));
    }
    return items;
}

function readOneOf<TToken extends string>(value: unknown, allowed: readonly TToken[], field: string): TToken {
    if (typeof value === 'string') {
        const match = allowed.find((candidate) => candidate === value);
        if (match !== undefined) {
            return match;
        }
    }
    throw new Error(`[AudioEngine] unrecognized ${field}: ${String(value)}`);
}

function parseRequestedDevice(value: unknown, field: string): NativeRequestedAudioDevice | null {
    if (value === null || value === undefined) {
        return null;
    }
    const record = requireRecord(value, field);
    return {
        id: requireString(record.id, `${field}.id`),
        name: readNullableString(record.name, `${field}.name`),
    };
}

function parseFallbackNotice(value: unknown, field: string): NativeOutputDeviceFallbackNotice | null {
    if (value === null || value === undefined) {
        return null;
    }
    const record = requireRecord(value, field);
    return {
        requestedDeviceId: requireString(record.requestedDeviceId, `${field}.requestedDeviceId`),
        requestedDeviceName: readNullableString(record.requestedDeviceName, `${field}.requestedDeviceName`),
        grantedDeviceId: readNullableString(record.grantedDeviceId, `${field}.grantedDeviceId`),
        grantedDeviceName: readNullableString(record.grantedDeviceName, `${field}.grantedDeviceName`),
        reason: readOneOf(record.reason, FALLBACK_REASONS, `${field}.reason`),
    };
}

function parseClockDriftWarning(value: unknown, field: string): NativeClockDriftWarning | null {
    if (value === null || value === undefined) {
        return null;
    }
    const record = requireRecord(value, field);
    return {
        outputDeviceId: requireString(record.outputDeviceId, `${field}.outputDeviceId`),
        outputDeviceName: readNullableString(record.outputDeviceName, `${field}.outputDeviceName`),
        inputDeviceId: requireString(record.inputDeviceId, `${field}.inputDeviceId`),
        inputDeviceName: readNullableString(record.inputDeviceName, `${field}.inputDeviceName`),
        aggregateDeviceHint: readNullableString(record.aggregateDeviceHint, `${field}.aggregateDeviceHint`),
    };
}

function parseDeviceDescriptor(value: unknown, field: string): NativeAudioDeviceDescriptor {
    const record = requireRecord(value, field);
    return {
        id: requireString(record.id, `${field}.id`),
        name: requireString(record.name, `${field}.name`),
        isDefault: requireBoolean(record.isDefault, `${field}.isDefault`),
        supportedMinBufferFrames: readNullableNumber(
            record.supportedMinBufferFrames,
            `${field}.supportedMinBufferFrames`
        ),
        supportedMaxBufferFrames: readNullableNumber(
            record.supportedMaxBufferFrames,
            `${field}.supportedMaxBufferFrames`
        ),
        supportedStepBufferFrames: readNullableNumber(
            record.supportedStepBufferFrames,
            `${field}.supportedStepBufferFrames`
        ),
        supportedSampleRates: readNumberArray(record.supportedSampleRates, `${field}.supportedSampleRates`),
    };
}

function parseDescriptorList(value: unknown, field: string): NativeAudioDeviceDescriptor[] {
    if (!Array.isArray(value)) {
        throw new Error(`[AudioEngine] invalid ${field}: expected array`);
    }
    return value.map((entry, index) => parseDeviceDescriptor(entry, `${field}[${String(index)}]`));
}

export function parseAudioDeviceInventoryResponse(response: unknown): NativeAudioDeviceInventory {
    const record = requireRecord(response, 'list_audio_devices');
    return {
        outputs: parseDescriptorList(record.outputs, 'list_audio_devices.outputs'),
        inputs: parseDescriptorList(record.inputs, 'list_audio_devices.inputs'),
    };
}

export function parseAudioDeviceStatusResponse(response: unknown): NativeAudioDeviceStatus {
    const record = requireRecord(response, 'get_audio_device_status');
    return {
        running: requireBoolean(record.running, 'get_audio_device_status.running'),
        requestedOutputDevice: parseRequestedDevice(
            record.requestedOutputDevice,
            'get_audio_device_status.requestedOutputDevice'
        ),
        grantedOutputDeviceId: readNullableString(
            record.grantedOutputDeviceId,
            'get_audio_device_status.grantedOutputDeviceId'
        ),
        grantedOutputDeviceName: readNullableString(
            record.grantedOutputDeviceName,
            'get_audio_device_status.grantedOutputDeviceName'
        ),
        outputFallbackNotice: parseFallbackNotice(
            record.outputFallbackNotice,
            'get_audio_device_status.outputFallbackNotice'
        ),
        requestedInputDevice: parseRequestedDevice(
            record.requestedInputDevice,
            'get_audio_device_status.requestedInputDevice'
        ),
        clockDriftWarning: parseClockDriftWarning(
            record.clockDriftWarning,
            'get_audio_device_status.clockDriftWarning'
        ),
        requestedSampleRate: readNullableNumber(
            record.requestedSampleRate,
            'get_audio_device_status.requestedSampleRate'
        ),
        grantedSampleRate: readNullableNumber(
            record.grantedSampleRate,
            'get_audio_device_status.grantedSampleRate'
        ),
        supportedSampleRates: readNumberArray(
            record.supportedSampleRates,
            'get_audio_device_status.supportedSampleRates'
        ),
    };
}

export function parseAudioBufferStatusResponse(response: unknown): NativeAudioBufferStatus {
    const record = requireRecord(response, 'get_audio_buffer_status');
    return {
        running: requireBoolean(record.running, 'get_audio_buffer_status.running'),
        requestedBufferFrames: readNullableNumber(
            record.requestedBufferFrames,
            'get_audio_buffer_status.requestedBufferFrames'
        ),
        grantedBufferFrames: readNullableNumber(
            record.grantedBufferFrames,
            'get_audio_buffer_status.grantedBufferFrames'
        ),
        supportedMinBufferFrames: readNullableNumber(
            record.supportedMinBufferFrames,
            'get_audio_buffer_status.supportedMinBufferFrames'
        ),
        supportedMaxBufferFrames: readNullableNumber(
            record.supportedMaxBufferFrames,
            'get_audio_buffer_status.supportedMaxBufferFrames'
        ),
        supportedStepBufferFrames: readNullableNumber(
            record.supportedStepBufferFrames,
            'get_audio_buffer_status.supportedStepBufferFrames'
        ),
        sampleRate: requireFiniteNumber(record.sampleRate, 'get_audio_buffer_status.sampleRate'),
    };
}

export function parseReconfigureBufferResponse(response: unknown): NativeReconfigureBufferResult {
    const record = requireRecord(response, 'set_preferred_buffer_frames');
    return {
        outcome: readOneOf(record.outcome, BUFFER_OUTCOMES, 'set_preferred_buffer_frames.outcome'),
        requestedBufferFrames: readNullableNumber(
            record.requestedBufferFrames,
            'set_preferred_buffer_frames.requestedBufferFrames'
        ),
        retiredInstanceIds: readStringArray(
            record.retiredInstanceIds,
            'set_preferred_buffer_frames.retiredInstanceIds'
        ),
    };
}

export function parseReconfigureDeviceResponse(response: unknown, command: string): NativeReconfigureDeviceResult {
    const record = requireRecord(response, command);
    return {
        outcome: readOneOf(record.outcome, DEVICE_OUTCOMES, `${command}.outcome`),
        retiredInstanceIds: readStringArray(record.retiredInstanceIds, `${command}.retiredInstanceIds`),
        clockDriftWarning: parseClockDriftWarning(record.clockDriftWarning, `${command}.clockDriftWarning`),
    };
}

export function parseReconfigureSampleRateResponse(response: unknown): NativeReconfigureSampleRateResult {
    const record = requireRecord(response, 'set_preferred_sample_rate');
    return {
        outcome: readOneOf(record.outcome, SAMPLE_RATE_OUTCOMES, 'set_preferred_sample_rate.outcome'),
        requestedSampleRate: readNullableNumber(
            record.requestedSampleRate,
            'set_preferred_sample_rate.requestedSampleRate'
        ),
        retiredInstanceIds: readStringArray(
            record.retiredInstanceIds,
            'set_preferred_sample_rate.retiredInstanceIds'
        ),
    };
}
