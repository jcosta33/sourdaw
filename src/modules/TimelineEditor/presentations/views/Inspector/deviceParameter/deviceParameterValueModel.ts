import { type TrackStoreState } from '#/modules/Arrangement/stores';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { captureProjectTransitionAuthority } from '#/modules/Project/useCases';
import { createDeviceAutomationTargetId } from '#/utils/automationDeviceTarget';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type DeviceParameterView as DeviceParameter } from '../../../../models/PluginDescriptorViewTypes';
import { type Device } from '../../../../models/TrackViewTypes';
import { findEquivalentAutomationLane } from '../../../helpers/automationViewHelpers';

export type DeviceAutomationLane = {
    id: string;
    trackId: string;
    clipId?: string;
    parameterId: string;
};

export type DeviceAutomationState = { lanes: DeviceAutomationLane[] };

/**
 * Build an O(1) lookup keyed by `trackId|parameterId` so each
 * DeviceParameterControl instance can skip the full `lanes.find()` scan
 * (see audit §115.1). React Compiler memoizes this call on `lanes` identity,
 * so the lookup is rebuilt at most once per automation-store update.
 */
export function buildLaneLookup(lanes: DeviceAutomationLane[]): Map<string, DeviceAutomationLane> {
    const map = new Map<string, DeviceAutomationLane>();
    for (const lane of lanes) {
        if (lane.clipId) {
            continue;
        }
        map.set(`${lane.trackId}|${lane.parameterId}`, lane);
    }
    return map;
}

/** Compute a sensible step from the parameter range and type. */
export function deriveStep(param: DeviceParameter): number {
    if (param.type === 'int') {
        return 1;
    }
    const range = param.maxValue - param.minValue;
    // Aim for ~200 discrete positions across the full range
    const raw = range / 200;
    // Snap to a "nice" precision: find the order of magnitude and round
    if (raw >= 1) {
        return Math.max(1, Math.round(raw));
    }
    // For sub-1 steps, round to the nearest power-of-10 fraction
    const mag = 10 ** Math.floor(Math.log10(raw));
    return Math.max(0.001, Math.round(raw / mag) * mag);
}

/** Format display value with appropriate precision. */
export function formatDisplayValue(value: number, param: DeviceParameter): string {
    if (param.type === 'int') {
        return String(Math.round(value));
    }
    // Precision follows the step the knob actually moves in, not the declared
    // span. Deriving it from the span made the readout hostage to the floor:
    // widening `phaser-rate` from 0.1 to 0 moved its range 9.9 → 10 and tipped
    // it across a `range >= 10` boundary, so a 0.05 Hz preset value would have
    // rendered as "0.1". The step is 0.05 under either floor, and a control
    // that steps by 0.05 wants two decimals whatever its endpoints are.
    //
    // This does shift 0..1 parameters (step 0.005) from 2 decimals to 3 — a
    // deliberate call: those are the controls whose steps were being rounded
    // away. The cap keeps it at three.
    const step = deriveStep(param);
    return value.toFixed(Math.min(3, Math.max(0, Math.ceil(-Math.log10(step)))));
}

export function formatDeviceParameterDisplay(value: number, param: DeviceParameter): { value: string; unit: string } {
    const isShortAttack =
        param.id === 'attack' && (param.deviceId === 'faust-1176-compressor' || param.deviceId === 'faust-noise-gate');
    if (isShortAttack) {
        return { value: (value * 1000).toFixed(5), unit: 'ms' };
    }
    return { value: formatDisplayValue(value, param), unit: param.unit };
}

export function isDiscreteParameter(param: DeviceParameter): boolean {
    if (param.type === 'bool') {
        return true;
    }
    if (param.type === 'choice' && !!param.choices?.length) {
        return true;
    }
    if (!param.legalSet) {
        return false;
    }
    return param.legalSet.values.length > 0;
}

type DeviceLaneResolutionInput = {
    lanes: DeviceAutomationLane[];
    tracks: TrackStoreState['tracks'];
    trackId: string;
    device: Device;
    param: DeviceParameter;
};

export const resolveDeviceParameterLane = ({ lanes, tracks, trackId, device, param }: DeviceLaneResolutionInput) => {
    const laneLookup = buildLaneLookup(lanes);
    const targetId = createDeviceAutomationTargetId(device.id, param.id);
    const owner = tracks.find((track) => track.id === trackId);
    const devices: Device[] = owner?.devices ?? [device];
    const activeLane =
        laneLookup.get(`${trackId}|${targetId}`) ??
        findEquivalentAutomationLane(
            targetId,
            lanes.filter((lane) => lane.trackId === trackId && !lane.clipId),
            devices
        );
    return { targetId, owner, devices, activeLane, hasAutomation: !!activeLane };
};

export type CommitDeviceParameterInput = {
    device: Device;
    param: DeviceParameter;
    trackId: string;
    owner: { frozen?: boolean } | undefined;
    devices: Device[];
    selectedValue: number;
};

export const commitDeviceParameterValue = ({
    device,
    param,
    trackId,
    owner,
    devices,
    selectedValue,
}: CommitDeviceParameterInput): void => {
    if (device.parameterValues[param.id] === selectedValue) {
        return;
    }
    const authority = captureProjectTransitionAuthority();
    const valuePresent = Object.hasOwn(device.parameterValues, param.id);
    void executeUserAppAction(
        {
            type: 'setDeviceParameter',
            payload: {
                deviceId: device.id,
                paramId: param.id,
                value: selectedValue,
                expectedTrackId: trackId,
                expectedDeviceType: device.type,
                expectedDeviceIds: devices.map((candidate) => candidate.id),
                expectedValuePresent: valuePresent,
                expectedValue: valuePresent ? device.parameterValues[param.id] : undefined,
                expectedTrackFrozen: owner?.frozen,
            },
        },
        { shouldExecute: authority.isCurrent }
    ).catch((error: unknown) => {
        notifyUser(error instanceof Error ? error.message : 'Device parameter change failed', 'error');
    });
};

export const knobSizeForName = (name: string): 'xl' | 'lg' => {
    const lower = name.toLowerCase();
    if (
        lower.includes('mix') ||
        lower.includes('dry/wet') ||
        lower.includes('threshold') ||
        lower.includes('time') ||
        lower.includes('rate')
    ) {
        return 'xl';
    }
    return 'lg';
};

export type ParameterChangeOptions = { isTransient: boolean; recordingSample: boolean };

export type ParameterRangeMapping = {
    isLog: boolean;
    min: number;
    max: number;
    mappedStep: number;
    mappedFineStep: number;
    mappedValue: number;
    mappedDefaultValue: number;
    applyValue: (linearValue: number, options: ParameterChangeOptions) => void;
};

type ParameterRangeMappingInput = {
    param: DeviceParameter;
    value: number;
    handleKnobChange: (nextValue: number, isTransient?: boolean, recordingSample?: boolean) => void;
};

const resolveDefaultValue = (defaultValue: number | undefined, value: number): number => defaultValue ?? value;

export const buildParameterRangeMapping = ({
    param,
    value,
    handleKnobChange,
}: ParameterRangeMappingInput): ParameterRangeMapping => {
    const isLog = param.scaling === 'log';
    const step = deriveStep(param);
    const fineStep = step / 10;
    // The control spans exactly the range a write is held to. It must not
    // narrow it: `RotaryKnob` clamps to `min`, so a tighter floor here would
    // rewrite any stored value below it on the first drag, one-way.
    const min = isLog ? 0 : param.minValue;
    const max = isLog ? 1 : param.maxValue;
    const mappedStep = isLog ? 0.001 : step;
    const mappedFineStep = isLog ? 0.0001 : fineStep;

    const logFloor = param.minValue || 0.001;
    const toLinear = (logVal: number): number => {
        const clampVal = Math.max(logFloor, Math.min(param.maxValue, logVal));
        return Math.log(clampVal / logFloor) / Math.log(param.maxValue / logFloor);
    };
    const toLog = (linearVal: number): number => logFloor * (param.maxValue / logFloor) ** linearVal;

    let mappedValue = value;
    if (isLog) {
        mappedValue = toLinear(value);
    }
    let mappedDefaultValue = resolveDefaultValue(param.defaultValue, param.value);
    if (isLog) {
        mappedDefaultValue = toLinear(mappedDefaultValue);
    }

    const applyValue = (linearValue: number, options: ParameterChangeOptions): void => {
        let nextValue = linearValue;
        if (isLog) {
            nextValue = toLog(linearValue);
        }
        handleKnobChange(nextValue, options.isTransient, options.recordingSample);
    };

    return { isLog, min, max, mappedStep, mappedFineStep, mappedValue, mappedDefaultValue, applyValue };
};
