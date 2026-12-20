import { type ExternalPluginParameterState, type PluginScanState } from '#/modules/PluginHost/stores';
import { getDeviceAutomationParameterId, resolveDeviceAutomationTargetIndex } from '#/utils/automationDeviceTarget';

import { isDeviceParameterAutomatable } from '../models/DeviceParameterLaw';
import { type DeviceParameter } from '../models/DeviceParameterTypes';
import { type Device, type Track } from '../models/Track';

import { acceptsExternalPluginAutomationParameter } from './acceptsExternalPluginAutomationParameter';
import { getAutomationDeviceDescriptor } from './getAutomationDeviceDescriptor';
import { getTrackById } from './getTrackById';

type AutomationTargetDevice = { type: string; externalInstanceId?: string };

export type AutomationParameterSnapshotInputs = {
    /** Track snapshot to resolve against; omitted reads the live track store. */
    tracks?: readonly Track[];
    /** External-plugin parameter snapshot; omitted reads the live store. */
    externalPluginParameterState?: ExternalPluginParameterState;
    /** Scanned-plugin metadata for normalized-plugin detection; omitted reads the live store. */
    scannedPlugins?: PluginScanState['scannedPlugins'];
};

type AutomationParameterTarget = AutomationParameterSnapshotInputs & {
    trackId: string;
    parameterTargetId: string;
};

type ResolvedAutomationParameter = {
    device: Device;
    parameter: DeviceParameter;
};

/**
 * Whether a curve may drive this parameter on this device.
 *
 * An external plugin instance is held to the parameter list it published,
 * because the permissive "no declared contract" branch of
 * `isDeviceParameterAutomatable` would otherwise accept any id at all —
 * including one the plugin does not have.
 */
function acceptsAutomationParameter(
    device: AutomationTargetDevice,
    parameterId: string,
    externalPluginParameterState?: ExternalPluginParameterState
): boolean {
    if (device.externalInstanceId !== undefined) {
        return acceptsExternalPluginAutomationParameter(
            device.externalInstanceId,
            parameterId,
            externalPluginParameterState
        );
    }

    const descriptor = getAutomationDeviceDescriptor(device.type);
    return isDeviceParameterAutomatable({ deviceType: descriptor?.id ?? device.type, paramId: parameterId });
}

/**
 * The device and descriptor parameter an automation target addresses, resolved
 * through the same canonical, legacy and ambiguity rules for every caller.
 */
export function resolveAutomationParameterTarget({
    trackId,
    parameterTargetId,
    tracks,
    externalPluginParameterState,
}: AutomationParameterTarget): ResolvedAutomationParameter | null {
    const track = tracks === undefined ? getTrackById(trackId) : tracks.find((candidate) => candidate.id === trackId);
    const parameterId = getDeviceAutomationParameterId(parameterTargetId);
    if (!track || !parameterId) {
        return null;
    }

    const deviceIndex = resolveDeviceAutomationTargetIndex(parameterTargetId, track.devices, (device, candidateId) =>
        acceptsAutomationParameter(device, candidateId, externalPluginParameterState)
    );
    const device = track.devices[deviceIndex];
    if (!device) {
        return null;
    }

    const parameter =
        getAutomationDeviceDescriptor(
            device.type,
            device.externalInstanceId,
            externalPluginParameterState
        )?.parameters.find((candidate) => candidate.id === parameterId) ?? null;
    return parameter ? { device, parameter } : null;
}

/**
 * The descriptor parameter an automation target addresses, resolved through
 * the same canonical, legacy and ambiguity rules for every caller.
 */
export function resolveAutomationParameter(input: AutomationParameterTarget): DeviceParameter | null {
    return resolveAutomationParameterTarget(input)?.parameter ?? null;
}
