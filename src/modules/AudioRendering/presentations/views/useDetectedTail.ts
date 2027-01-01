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

/** `inputs` is `null` once the measurement is only being held, so that going live measures again. */
type Measurement = { inputs: readonly unknown[] | null; tail: DetectedTail };

const isMeasuredFrom = (measurement: Measurement | null, inputs: readonly unknown[]): measurement is Measurement =>
    measurement?.inputs?.every((input, index) => Object.is(input, inputs[index])) === true;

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
    // The compiler's cache would hand a reopened dialog the old measurement, so this hook keeps its own.
    'use no memo';

    const modulation = useStore(modulationStore, emptyModState);
    const hostedTails = useStore(externalPluginTailStore, defaultExternalPluginTailState);
    const engineDiagnostics = useStore(engineRtDiagnosticsStore, defaultEngineRtDiagnosticsState);
    const [measurement, setMeasurement] = useState<Measurement | null>(null);

    if (!enabled) {
        return null;
    }
    if (!live) {
        if (measurement?.inputs) {
            setMeasurement({ inputs: null, tail: measurement.tail });
        }
        return measurement?.tail ?? null;
    }

    const engineSampleRate = engineSampleRateOf(engineDiagnostics);
    const hostedTailSamples = hostedTails.tailSamplesByInstanceId;
    const inputs = [
        honorMuted,
        tracks,
        soloMode,
        automationLanes,
        modulation.modulators,
        hostedTailSamples,
        engineSampleRate,
    ];
    if (isMeasuredFrom(measurement, inputs)) {
        return measurement.tail;
    }

    const tail = getAutoDetectedTailSeconds({
        tailForDeviceType: (deviceType) => getPluginById(deviceType)?.tail,
        hostedTailSamplesByInstanceId: hostedTailSamples,
        engineSampleRate,
        honorMuted,
        tracks,
        soloMode,
        automationLanes,
        modulatorPlans: buildOfflineModulatorPlans({ tracks, modulators: modulation.modulators }),
    });
    setMeasurement({ inputs, tail });
    return tail;
};
