import { useState } from 'react';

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

const isSameTail = (held: DetectedTail | null, next: DetectedTail): boolean =>
    held !== null &&
    held.seconds === next.seconds &&
    held.uncappedSeconds === next.uncappedSeconds &&
    held.clamped === next.clamped;

/**
 * The tail an auto-detected export reserves; `null` while the musician sets it by hand. It is measured only
 * while `live`, and otherwise holds what was last measured, so that a closing dialog keeps its figures.
 */
export const useDetectedTail = ({
    enabled,
    live,
    honorMuted,
    tracks,
    soloMode,
    automationLanes,
}: {
    enabled: boolean;
    live: boolean;
    honorMuted: boolean;
    tracks: readonly Track[];
    soloMode: SoloMode;
    automationLanes: readonly AutomationLane[];
}): DetectedTail | null => {
    const modulation = useStore(modulationStore, emptyModState);
    const hostedTails = useStore(externalPluginTailStore, defaultExternalPluginTailState);
    const engineDiagnostics = useStore(engineRtDiagnosticsStore, defaultEngineRtDiagnosticsState);
    const [held, setHeld] = useState<DetectedTail | null>(null);

    if (!enabled) {
        return null;
    }
    if (!live) {
        return held;
    }

    const detected = getAutoDetectedTailSeconds({
        tailForDeviceType: (deviceType) => getPluginById(deviceType)?.tail,
        hostedTailSamplesByInstanceId: hostedTails.tailSamplesByInstanceId,
        engineSampleRate: engineSampleRateOf(engineDiagnostics),
        honorMuted,
        tracks,
        soloMode,
        automationLanes,
        modulatorPlans: buildOfflineModulatorPlans({ tracks, modulators: modulation.modulators }),
    });
    if (!isSameTail(held, detected)) {
        setHeld(detected);
    }
    return detected;
};
