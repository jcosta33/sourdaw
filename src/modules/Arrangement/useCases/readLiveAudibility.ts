import { hostsPadOutputs } from '#/modules/AudioEngine/useCases';
import { sidechainStore } from '#/modules/Routing/stores';

import { type Track } from '../models/Track';
import { deriveEffectiveAudibility, type EffectiveAudibility } from '../stores/effectiveAudibility';
import { soloModeStore, type SoloModeState } from '../stores/soloModeStore';
import { shouldCreateLiveTrackStrip } from '../stores/trackEligibility';

/**
 * The live solo read model, derived exactly as the live solo path derives it:
 * the strip set excludes a disabled track, exactly as `readLiveStripTracks` does.
 */
export function readLiveAudibility(
    tracks: Track[],
    soloMode: SoloModeState['soloMode'] = soloModeStore.value?.soloMode ?? 'sip',
    canAutomationOpenSend?: (track: Track, busId: string) => boolean,
    sidechainRoutes = sidechainStore.value?.routes
): EffectiveAudibility {
    const stripTrackIds = new Set(
        tracks
            .filter(
                (track) =>
                    !track.disabled &&
                    shouldCreateLiveTrackStrip(track, hostsPadOutputs) &&
                    tracks.filter((candidate) => candidate.id === track.id).length === 1
            )
            .map((track) => track.id)
    );
    return deriveEffectiveAudibility({
        tracks,
        soloMode,
        stripTrackIds,
        sidechainRoutes,
        canAutomationOpenSend,
    });
}
