export type NativeAudioDeviceDescriptor = {
    readonly id: string;
    readonly name: string;
    readonly isDefault: boolean;
    readonly supportedMinBufferFrames: number | null;
    readonly supportedMaxBufferFrames: number | null;
    readonly supportedStepBufferFrames: number | null;
    readonly supportedSampleRates: readonly number[];
};

export type NativeAudioDeviceInventory = {
    readonly outputs: readonly NativeAudioDeviceDescriptor[];
    readonly inputs: readonly NativeAudioDeviceDescriptor[];
};

export type NativeRequestedAudioDevice = {
    readonly id: string;
    readonly name: string | null;
};

export type NativeOutputFallbackReason = 'device-missing' | 'open-failed';

export type NativeOutputDeviceFallbackNotice = {
    readonly requestedDeviceId: string;
    readonly requestedDeviceName: string | null;
    readonly grantedDeviceId: string | null;
    readonly grantedDeviceName: string | null;
    readonly reason: NativeOutputFallbackReason;
};

export type NativeClockDriftWarning = {
    readonly outputDeviceId: string;
    readonly outputDeviceName: string | null;
    readonly inputDeviceId: string;
    readonly inputDeviceName: string | null;
    readonly aggregateDeviceHint: string | null;
};

export type NativeAudioDeviceStatus = {
    readonly running: boolean;
    readonly requestedOutputDevice: NativeRequestedAudioDevice | null;
    readonly grantedOutputDeviceId: string | null;
    readonly grantedOutputDeviceName: string | null;
    readonly outputFallbackNotice: NativeOutputDeviceFallbackNotice | null;
    readonly requestedInputDevice: NativeRequestedAudioDevice | null;
    readonly clockDriftWarning: NativeClockDriftWarning | null;
    readonly requestedSampleRate: number | null;
    readonly grantedSampleRate: number | null;
    readonly supportedSampleRates: readonly number[];
};

export type NativeAudioBufferStatus = {
    readonly running: boolean;
    readonly requestedBufferFrames: number | null;
    readonly grantedBufferFrames: number | null;
    readonly supportedMinBufferFrames: number | null;
    readonly supportedMaxBufferFrames: number | null;
    readonly supportedStepBufferFrames: number | null;
    readonly sampleRate: number;
};

export type NativeReconfigureBufferOutcome =
    'applied' | 'unchanged' | 'refused-while-recording' | 'invalid-buffer-size';

export type NativeReconfigureBufferResult = {
    readonly outcome: NativeReconfigureBufferOutcome;
    readonly requestedBufferFrames: number | null;
    readonly retiredInstanceIds: readonly string[];
};

export type NativeReconfigureDeviceOutcome = 'applied' | 'unchanged' | 'refused-while-recording' | 'invalid-device-id';

export type NativeReconfigureDeviceResult = {
    readonly outcome: NativeReconfigureDeviceOutcome;
    readonly retiredInstanceIds: readonly string[];
    readonly clockDriftWarning: NativeClockDriftWarning | null;
};

export type NativeReconfigureSampleRateOutcome =
    'applied' | 'unchanged' | 'refused-while-recording' | 'invalid-sample-rate';

export type NativeReconfigureSampleRateResult = {
    readonly outcome: NativeReconfigureSampleRateOutcome;
    readonly requestedSampleRate: number | null;
    readonly retiredInstanceIds: readonly string[];
};

export type NativeAudioSettings = {
    readonly outputDevice: NativeRequestedAudioDevice | null;
    readonly inputDevice: NativeRequestedAudioDevice | null;
    readonly bufferFrames: number | null;
    readonly sampleRate: number | null;
};

export type NativeAudioSettingsState = {
    readonly inventory: NativeAudioDeviceInventory;
    readonly deviceStatus: NativeAudioDeviceStatus | null;
    readonly bufferStatus: NativeAudioBufferStatus | null;
    readonly savedSettings: NativeAudioSettings;
    readonly loading: boolean;
    readonly reconfiguring: boolean;
    readonly lastError: string | null;
};

export const defaultNativeAudioSettings: NativeAudioSettings = {
    outputDevice: null,
    inputDevice: null,
    bufferFrames: null,
    sampleRate: null,
};

export const defaultNativeAudioSettingsState: NativeAudioSettingsState = {
    inventory: { outputs: [], inputs: [] },
    deviceStatus: null,
    bufferStatus: null,
    savedSettings: defaultNativeAudioSettings,
    loading: false,
    reconfiguring: false,
    lastError: null,
};

const STANDARD_BUFFER_POWERS_OF_TWO: readonly number[] = [16, 32, 64, 128, 256, 512, 1024, 2048, 4096, 8192];
const MAX_ALL_STEPPED_OPTIONS = 16;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeRequestedDevice(raw: unknown): NativeRequestedAudioDevice | null {
    if (!isRecord(raw) || typeof raw.id !== 'string') {
        return null;
    }
    const id = raw.id.trim();
    if (id.length === 0) {
        return null;
    }
    const name = typeof raw.name === 'string' && raw.name.trim().length > 0 ? raw.name.trim() : null;
    return { id, name };
}

function normalizePositiveInteger(raw: unknown): number | null {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw) || raw <= 0) {
        return null;
    }
    return raw;
}

/** Validate raw persisted native audio preferences, replacing invalid fields with null. */
export function normalizeNativeAudioSettings(raw: unknown): NativeAudioSettings {
    if (!isRecord(raw)) {
        return defaultNativeAudioSettings;
    }
    return {
        outputDevice: normalizeRequestedDevice(raw.outputDevice),
        inputDevice: normalizeRequestedDevice(raw.inputDevice),
        bufferFrames: normalizePositiveInteger(raw.bufferFrames),
        sampleRate: normalizePositiveInteger(raw.sampleRate),
    };
}

function addIncludedFrames(
    sizes: Set<number>,
    includeFrames: readonly (number | null | undefined)[] | undefined,
    bounds: { readonly min: number; readonly max: number; readonly step: number }
): void {
    if (!includeFrames) {
        return;
    }
    const { min, max, step } = bounds;
    for (const candidate of includeFrames) {
        if (
            typeof candidate === 'number' &&
            Number.isFinite(candidate) &&
            Number.isInteger(candidate) &&
            candidate >= min &&
            candidate <= max &&
            (candidate - min) % step === 0
        ) {
            sizes.add(candidate);
        }
    }
}

function deriveUnsteppedBufferSizes(
    min: number,
    max: number,
    includeFrames: readonly (number | null | undefined)[] | undefined
): number[] {
    const sizes = new Set<number>([min, max]);
    for (const power of STANDARD_BUFFER_POWERS_OF_TWO) {
        if (power >= min && power <= max) {
            sizes.add(power);
        }
    }
    addIncludedFrames(sizes, includeFrames, { min, max, step: 1 });
    return Array.from(sizes).sort((a, b) => a - b);
}

function closestAlignedMultiple(target: number, min: number, max: number, step: number): number {
    const stepIndex = Math.round((target - min) / step);
    const candidate = min + Math.max(0, stepIndex) * step;
    if (candidate <= max) {
        return candidate;
    }
    return min + Math.floor((max - min) / step) * step;
}

function deriveSteppedBufferSizes(
    min: number,
    max: number,
    step: number,
    includeFrames: readonly (number | null | undefined)[] | undefined
): number[] {
    const totalMultiples = Math.floor((max - min) / step) + 1;
    const sizes = new Set<number>();

    if (totalMultiples <= MAX_ALL_STEPPED_OPTIONS) {
        for (let index = 0; index < totalMultiples; index += 1) {
            sizes.add(min + index * step);
        }
        return Array.from(sizes).sort((a, b) => a - b);
    }

    sizes.add(min);
    sizes.add(min + (totalMultiples - 1) * step);
    for (const power of STANDARD_BUFFER_POWERS_OF_TWO) {
        if (power >= min && power <= max) {
            sizes.add(closestAlignedMultiple(power, min, max, step));
        }
    }
    addIncludedFrames(sizes, includeFrames, { min, max, step });
    return Array.from(sizes).sort((a, b) => a - b);
}

/**
 * Derive selectable hardware buffer sizes strictly within the device's reported range.
 * Returns an empty list when the device reports no valid range.
 */
export function deriveSupportedBufferSizes(
    range: { readonly min: number | null; readonly max: number | null; readonly step: number | null },
    includeFrames?: readonly (number | null | undefined)[]
): number[] {
    if (
        range.min === null ||
        range.max === null ||
        !Number.isFinite(range.min) ||
        !Number.isFinite(range.max) ||
        range.min <= 0 ||
        range.max < range.min
    ) {
        return [];
    }

    const min = Math.ceil(range.min);
    const max = Math.floor(range.max);
    if (max < min) {
        return [];
    }

    const step = range.step !== null && Number.isFinite(range.step) && range.step > 0 ? Math.floor(range.step) : 1;

    if (step === 1) {
        return deriveUnsteppedBufferSizes(min, max, includeFrames);
    }
    return deriveSteppedBufferSizes(min, max, step, includeFrames);
}

/** Format a buffer size option with its round-trip block duration when sample rate is known. */
export function formatBufferSizeLabel(frames: number, sampleRateHz: number | null): string {
    if (sampleRateHz !== null && Number.isFinite(sampleRateHz) && sampleRateHz > 0) {
        const ms = ((frames / sampleRateHz) * 1000).toFixed(1);
        return `${String(frames)} samples (${ms} ms)`;
    }
    return `${String(frames)} samples`;
}

/** Format a sample rate in Hz as a compact kHz label (e.g. 44100 -> "44.1 kHz"). */
export function formatSampleRateKhz(sampleRateHz: number): string {
    const khz = Number((sampleRateHz / 1000).toFixed(3));
    return `${String(khz)} kHz`;
}
