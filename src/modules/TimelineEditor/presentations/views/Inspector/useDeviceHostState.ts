import { useStore } from '#/infra/store/useStore';
import {
    pluginScanStore,
    defaultPluginScanState,
    externalPluginActivationStore,
    defaultExternalPluginActivationState,
    pluginGuiStore,
    defaultPluginGuiState,
    externalPluginRestoreFailureStore,
    defaultExternalPluginRestoreFailureState,
} from '#/modules/PluginHost/stores';
import { isSupportedPluginFormat } from '#/modules/PluginHost/useCases';

import { type DeviceHostState } from './deriveDeviceSlot';

/** What the plugin host says, in the shape a device's slot is derived from. */
export function useDeviceHostState(): DeviceHostState {
    const scanState = useStore(pluginScanStore, defaultPluginScanState);
    const activationState = useStore(externalPluginActivationStore, defaultExternalPluginActivationState);
    const guiState = useStore(pluginGuiStore, defaultPluginGuiState);
    const restoreFailures = useStore(externalPluginRestoreFailureStore, defaultExternalPluginRestoreFailureState);

    return {
        supportedPlugins: scanState.scannedPlugins.filter((plugin) => isSupportedPluginFormat(plugin.format)),
        activations: activationState.byInstanceId,
        editors: guiState.byInstanceId,
        restoreFailureVersion: restoreFailures.version,
    };
}
