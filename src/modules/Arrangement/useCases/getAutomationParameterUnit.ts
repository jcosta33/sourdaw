import { defaultPluginScanState, pluginScanStore, type PluginScanState } from '#/modules/PluginHost/stores';
import { isSupportedPluginFormat } from '#/modules/PluginHost/useCases';

import { type Device } from '../models/Track';

import { resolveAutomationParameterTarget, type AutomationParameterSnapshotInputs } from './resolveAutomationParameter';

type GetAutomationParameterUnitInput = AutomationParameterSnapshotInputs & {
    trackId: string;
    parameterTargetId: string;
};

function isTrackOwnedParameterTarget(parameterTargetId: string): boolean {
    return parameterTargetId === 'gain' || parameterTargetId === 'pan' || parameterTargetId.startsWith('send:');
}

function findSupportedExternalPluginScanRecord(
    device: Device,
    scannedPlugins: PluginScanState['scannedPlugins']
): PluginScanState['scannedPlugins'][number] | undefined {
    if (device.externalPluginId === undefined) {
        return undefined;
    }
    return scannedPlugins
        .filter((plugin) => isSupportedPluginFormat(plugin.format))
        .find((plugin) => plugin.id === device.externalPluginId || plugin.descriptor_id === device.externalPluginId);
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

    if (resolved.device.externalInstanceId !== undefined) {
        const scanned =
            scannedPlugins ?? pluginScanStore.value?.scannedPlugins ?? defaultPluginScanState.scannedPlugins;
        const scanRecord = findSupportedExternalPluginScanRecord(resolved.device, scanned);
        if (scanRecord === undefined || scanRecord.format.toLowerCase() === 'vst3') {
            return '';
        }
    }
    return resolved.parameter.unit;
}
