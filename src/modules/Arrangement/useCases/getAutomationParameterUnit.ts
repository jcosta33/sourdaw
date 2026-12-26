import { defaultPluginScanState, pluginScanStore } from '#/modules/PluginHost/stores';
import { findScannedPluginForDevice } from '#/modules/PluginHost/useCases';

import { resolveAutomationParameterTarget, type AutomationParameterSnapshotInputs } from './resolveAutomationParameter';

type GetAutomationParameterUnitInput = AutomationParameterSnapshotInputs & {
    trackId: string;
    parameterTargetId: string;
};

function isTrackOwnedParameterTarget(parameterTargetId: string): boolean {
    return parameterTargetId === 'gain' || parameterTargetId === 'pan' || parameterTargetId.startsWith('send:');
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
        const scanRecord = findScannedPluginForDevice(resolved.device, scanned);
        if (scanRecord === undefined || scanRecord.format.toLowerCase() === 'vst3') {
            return '';
        }
    }
    return resolved.parameter.unit;
}
