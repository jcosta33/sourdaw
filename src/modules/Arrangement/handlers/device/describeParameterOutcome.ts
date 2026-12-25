import { getPluginById, type DeviceParameter } from '../../models/DeviceParameter';
import { clampDeviceParameterValue } from '../../models/DeviceParameterLaw';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';

function normalizeRoundedNumber(value: number): number {
    return Object.is(value, -0) || value === 0 ? 0 : value;
}

function formatNumericParameterValue(value: number, unit: string, precision: 'default' | 'fine'): string {
    if (!Number.isFinite(value)) {
        return String(value);
    }
    const rounded = normalizeRoundedNumber(
        precision === 'default' ? Number(value.toFixed(3)) : Number(value.toPrecision(9))
    );
    const sign = (unit === 'dB' || unit === 'dBTP') && rounded > 0 ? '+' : '';
    return `${sign}${String(rounded)}`;
}

function resolveParameterLabelValue(value: number, parameter: DeviceParameter): string | null {
    if (parameter.type === 'choice' && Number.isInteger(value)) {
        const choice = parameter.choices?.[value];
        if (choice !== undefined && choice.trim() !== '') {
            return choice;
        }
    }
    if (parameter.type === 'bool' && (value === 0 || value === 1)) {
        return value === 0 ? 'Off' : 'On';
    }
    return null;
}

function formatTransitionPair(input: {
    previousText: string;
    committedText: string;
    previousIsNumeric: boolean;
    committedIsNumeric: boolean;
    unit: string;
}): string {
    const { previousText, committedText, previousIsNumeric, committedIsNumeric, unit } = input;
    if (unit === ':1') {
        const fromText = previousIsNumeric ? `${previousText}:1` : previousText;
        const toText = committedIsNumeric ? `${committedText}:1` : committedText;
        return `${fromText} → ${toText}`;
    }
    if (!unit) {
        return `${previousText} → ${committedText}`;
    }
    if (previousIsNumeric && committedIsNumeric) {
        return `${previousText} → ${committedText} ${unit}`;
    }
    const fromText = previousIsNumeric ? `${previousText} ${unit}` : previousText;
    const toText = committedIsNumeric ? `${committedText} ${unit}` : committedText;
    return `${fromText} → ${toText}`;
}

function formatParameterTransition(previousValue: number, committedValue: number, parameter: DeviceParameter): string {
    const { unit } = parameter;
    const previousLabel = resolveParameterLabelValue(previousValue, parameter);
    const committedLabel = resolveParameterLabelValue(committedValue, parameter);
    const previousIsNumeric = previousLabel === null;
    const committedIsNumeric = committedLabel === null;

    if (!previousIsNumeric && !committedIsNumeric) {
        return `${previousLabel} → ${committedLabel}`;
    }

    let previousText = previousLabel ?? formatNumericParameterValue(previousValue, unit, 'default');
    let committedText = committedLabel ?? formatNumericParameterValue(committedValue, unit, 'default');

    if (previousIsNumeric && committedIsNumeric && previousValue !== committedValue && previousText === committedText) {
        previousText = formatNumericParameterValue(previousValue, unit, 'fine');
        committedText = formatNumericParameterValue(committedValue, unit, 'fine');
    }

    return formatTransitionPair({ previousText, committedText, previousIsNumeric, committedIsNumeric, unit });
}

function formatParameterTarget(input: {
    ownerName: string | undefined;
    deviceName: string | undefined;
    deviceType: string;
    parameterName: string;
}): string {
    const trackName = input.ownerName?.trim();
    const deviceName = input.deviceName?.trim() || input.deviceType;
    const target = `${deviceName} ${input.parameterName}`;
    return trackName ? `${trackName} · ${target}` : target;
}

function resolveOutcomeTarget(input: { deviceId: string; paramId: string }) {
    const owners = (getTrackStoreState()?.tracks ?? []).filter((track) =>
        track.devices.some((device) => device.id === input.deviceId)
    );
    const owner = owners.length === 1 ? owners[0] : undefined;
    const device = owner?.devices.find((candidate) => candidate.id === input.deviceId);
    const previousValue = device?.parameterValues[input.paramId];
    if (!owner || !device || previousValue === undefined) {
        return null;
    }
    const parameter = getPluginById(device.type)?.parameters.find((candidate) => candidate.id === input.paramId);
    if (!parameter) {
        return null;
    }
    return { owner, device, previousValue, parameter };
}

export function describeParameterOutcome(input: { deviceId: string; paramId: string; value: number }): string | null {
    const resolved = resolveOutcomeTarget(input);
    if (!resolved) {
        return null;
    }
    const { owner, device, previousValue, parameter } = resolved;
    const committedValue = clampDeviceParameterValue({
        deviceType: device.type,
        paramId: input.paramId,
        value: input.value,
    });
    const target = formatParameterTarget({
        ownerName: owner.name,
        deviceName: device.name,
        deviceType: device.type,
        parameterName: parameter.name,
    });
    const transition = formatParameterTransition(previousValue, committedValue, parameter);
    return `${target} ${transition}`;
}
