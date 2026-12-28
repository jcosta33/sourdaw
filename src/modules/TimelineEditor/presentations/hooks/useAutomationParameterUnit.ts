import { useStore } from '#/infra/store/useStore';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { getAutomationParameterUnit } from '#/modules/Arrangement/useCases';
import {
    defaultExternalPluginParameterState,
    defaultPluginScanState,
    externalPluginParameterStore,
    pluginScanStore,
} from '#/modules/PluginHost/stores';

type UseAutomationParameterUnitInput = {
    trackId: string;
    parameterTargetId: string;
};

/**
 * The parameter's display unit from subscribed metadata snapshots.
 *
 * Passing the snapshots into the use case keeps the dependency visible to the
 * React Compiler. Reading the stores imperatively inside the use case would be
 * memoized on the lane ids alone and go stale when a device, plugin snapshot,
 * or scan record changes.
 */
export function useAutomationParameterUnit({
    trackId,
    parameterTargetId,
}: UseAutomationParameterUnitInput): string | undefined {
    const trackState = useStore(trackStore, defaultTrackState);
    const externalPluginParameterState = useStore(externalPluginParameterStore, defaultExternalPluginParameterState);
    const scannedPlugins = useStore(pluginScanStore, defaultPluginScanState).scannedPlugins;
    return (
        getAutomationParameterUnit({
            trackId,
            parameterTargetId,
            tracks: trackState.tracks,
            externalPluginParameterState,
            scannedPlugins,
        }) ?? undefined
    );
}
