import { defaultPluginScanState, pluginScanStore, type PluginScanState } from '#/modules/PluginHost/stores';

import { type Device } from '../models/Track';

import { resolveAutomationParameterTarget, type AutomationParameterSnapshotInputs } from './resolveAutomationParameter';

type GetAutomationParameterUnitInput = AutomationParameterSnapshotInputs & {
    trackId: string;
    parameterTargetId: string;
};

function isTrackOwnedParameterTarget(parameterTargetId: string): boolean {
    return parameterTargetId === 'gain' || parameterTargetId === 'pan' || parameterTargetId.startsWith('send:');
}

function isNormalizedExternalPluginParameter(
    device: Device,
    scannedPlugins: PluginScanState['scannedPlugins']
): boolean {
    if (device.externalPluginId === undefined) {
        return false;
    }
    const scanned = scannedPlugins.find(
        (plugin) => plugin.id === device.externalPluginId || plugin.descriptor_id === device.externalPluginId
    );
    return scanned?.format.toLowerCase() === 'vst3';
}

/**
 * The unit a resolved automation parameter is displayed in: '' for a unitless
 * descriptor parameter, null when the target does not resolve to one.
 */
export function getAutomationParameterUnit({
    trackId,
    parameterTargetId,
    tracks,
    externalPluginParameterState,
    scannedPlugins,
}: GetAutomationParameterUnitInput): string | null {
    if (isTrackOwnedParameterTarget(parameterTargetId)) {
        return null;
    }

    const resolved = resolveAutomationParameterTarget({
        trackId,
        parameterTargetId,
        tracks,
        externalPluginParameterState,
    });
    if (!resolved) {
        return null;
    }

    if (resolved.device.externalPluginId !== undefined) {
        const scanned =
            scannedPlugins ?? pluginScanStore.value?.scannedPlugins ?? defaultPluginScanState.scannedPlugins;
        if (isNormalizedExternalPluginParameter(resolved.device, scanned)) {
            return '';
        }
    }
    return resolved.parameter.unit;
}
