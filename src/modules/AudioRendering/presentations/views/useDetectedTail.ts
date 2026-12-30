import { useStore } from '#/infra/store/useStore';
import { type SoloMode, type Track } from '#/modules/Arrangement/stores';
import { getPluginById } from '#/modules/Arrangement/useCases';
import { defaultEngineRtDiagnosticsState, engineRtDiagnosticsStore } from '#/modules/AudioEngine/stores';
import { engineSampleRateOf, getAutoDetectedTailSeconds } from '#/modules/AudioEngine/useCases';
import { modulationStore, type AutomationLane, type ModulationStoreState } from '#/modules/Automation/stores';
import { buildOfflineModulatorPlans } from '#/modules/Automation/useCases';
import { defaultExternalPluginTailState, externalPluginTailStore } from '#/modules/PluginHost/stores';

const emptyModState: ModulationStoreState = { modulators: [] };

export type DetectedTail = ReturnType<typeof getAutoDetectedTailSeconds>;

/** The tail an auto-detected export reserves, followed live; `null` while the musician sets it by hand. */
export const useDetectedTail = ({
    enabled,
    honorMuted,
    tracks,
    soloMode,
    automationLanes,
}: {
    enabled: boolean;
    honorMuted: boolean;
    tracks: readonly Track[];
    soloMode: SoloMode;
    automationLanes: readonly AutomationLane[];
}): DetectedTail | null => {
    const modulation = useStore(modulationStore, emptyModState);
    const hostedTails = useStore(externalPluginTailStore, defaultExternalPluginTailState);
    const engineDiagnostics = useStore(engineRtDiagnosticsStore, defaultEngineRtDiagnosticsState);

    if (!enabled) {
        return null;
    }

    return getAutoDetectedTailSeconds({
        tailForDeviceType: (deviceType) => getPluginById(deviceType)?.tail,
        hostedTailSamplesByInstanceId: hostedTails.tailSamplesByInstanceId,
        engineSampleRate: engineSampleRateOf(engineDiagnostics),
        honorMuted,
        tracks,
        soloMode,
        automationLanes,
        modulatorPlans: buildOfflineModulatorPlans({ tracks, modulators: modulation.modulators }),
    });
};
