import { type ReactElement } from 'react';

import { useStore } from '#/infra/store/useStore';
import { type SoloMode, type Track } from '#/modules/Arrangement/stores';
import { getPluginById } from '#/modules/Arrangement/useCases';
import { defaultEngineRtDiagnosticsState, engineRtDiagnosticsStore } from '#/modules/AudioEngine/stores';
import { engineSampleRateOf, getAutoDetectedTailSeconds } from '#/modules/AudioEngine/useCases';
import { modulationStore, type AutomationLane, type ModulationStoreState } from '#/modules/Automation/stores';
import { buildOfflineModulatorPlans } from '#/modules/Automation/useCases';
import { defaultExternalPluginTailState, externalPluginTailStore } from '#/modules/PluginHost/stores';

import { DEFAULT_EXPORT_TAIL_SECONDS } from './exportDialogDraft';

const emptyModState: ModulationStoreState = { modulators: [] };

/**
 * Shows the auto-detected tail, and says when the ceiling decided it.
 *
 * A clamped 60.00 s is indistinguishable from a computed 60.00 s otherwise, and
 * the difference matters: clamped means the render is shorter than the project
 * actually needs, so the export gets cut.
 */
export const DetectedTailLabel = ({
    detected,
    minimumSeconds,
}: {
    detected: { seconds: number; clamped: boolean };
    minimumSeconds: number;
}): ReactElement => {
    if (detected.clamped) {
        return (
            <span className="text-caption text-accent-amber">
                capped at {detected.seconds.toFixed(2)}s — this project needs a longer tail than one export can reserve,
                so it will be cut short
            </span>
        );
    }

    if (detected.seconds < minimumSeconds) {
        return (
            <span className="text-caption text-text-tertiary">
                {minimumSeconds.toFixed(2)}s minimum ({detected.seconds.toFixed(2)}s detected)
            </span>
        );
    }

    return <span className="text-caption text-text-tertiary">{detected.seconds.toFixed(2)}s detected</span>;
};

export const AutoDetectedTailLabel = ({
    honorMuted,
    tracks,
    soloMode,
    automationLanes,
}: {
    honorMuted: boolean;
    tracks: readonly Track[];
    soloMode: SoloMode;
    automationLanes: readonly AutomationLane[];
}): ReactElement => {
    const modulation = useStore(modulationStore, emptyModState);
    const hostedTails = useStore(externalPluginTailStore, defaultExternalPluginTailState);
    const engineDiagnostics = useStore(engineRtDiagnosticsStore, defaultEngineRtDiagnosticsState);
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
    return <DetectedTailLabel detected={detected} minimumSeconds={DEFAULT_EXPORT_TAIL_SECONDS} />;
};
