import {
    hostsPadOutputs,
    projectTrackFaderWithAdjustmentLayers,
    setTrackGain,
    setTrackMute,
    setTrackSoloGate,
} from '#/modules/AudioEngine/useCases';

import { type Track } from '../../models/Track';
import {
    applySoloLogic as calculateSoloLogic,
    type ApplySoloLogicOutput,
    type SoloLogicAction,
} from '../../services/applySoloLogic';
import { soloModeStore } from '../../stores/soloModeStore';
import { shouldCreateLiveTrackStrip } from '../../stores/trackEligibility';
import { getTrackStoreState } from '../getTrackStoreState';

let savedGains = new Map<string, number>();

type ApplySoloLogicUseCaseInput = {
    applyActions?: boolean;
    resetSavedGains?: boolean;
    trackId?: string;
    refreshSavedGainsFor?: ReadonlySet<string>;
};

function resolvePlannedSoloGain(
    action: Extract<SoloLogicAction, { type: 'setGain' }>,
    nextSavedGains: ApplySoloLogicOutput['savedGains'],
    projectRestoredGains: boolean
): number {
    // The solo plan keeps the saved base only while its unity override is active.
    const isRestoringGain = !nextSavedGains.has(action.trackId);
    if (projectRestoredGains && isRestoringGain) {
        return projectTrackFaderWithAdjustmentLayers(action.trackId, 'gain', action.gain);
    }
    return action.gain;
}

function applySoloEffects(
    result: ApplySoloLogicOutput,
    liveStripTrackIds: ReadonlySet<string>,
    trackId: string | undefined,
    projectRestoredGains: boolean
): void {
    const { ungatedFeederTrackIds, feederMutedByTrackId, directOutputMutedTrackIds, allowedSendBusIdsByTrackId } =
        result.sendAudition;

    for (const action of result.actions) {
        if (trackId && action.trackId !== trackId) {
            continue;
        }
        if (action.type === 'setGain') {
            const gain = resolvePlannedSoloGain(action, result.savedGains, projectRestoredGains);
            setTrackGain(action.trackId, gain);
            continue;
        }
        let muted = action.muted;
        if (ungatedFeederTrackIds.has(action.trackId)) {
            muted = feederMutedByTrackId.get(action.trackId) ?? action.muted;
        }
        setTrackMute(action.trackId, muted);
    }

    // FX-8 — the mute actions above cannot carry solo-in-place on their own. They
    // land on `postFaderGain`, which is downstream of the pre-fader send tap, so a
    // track solo had "muted" went on feeding its pre-fader sends into the return
    // buses — a solo that still played the reverb of everything it was isolating.
    // The gate closes the pre-fader tap instead, and is applied to every strip
    // track (not just the gated ones) so releasing a solo reopens the tap.
    //
    // #8783 — upstream send feeders stay ungated so a soloed return still hears
    // its send feed, while their direct output and sends leaving the feeder
    // subgraph are silenced via gate options.
    for (const stripTrackId of liveStripTrackIds) {
        if (trackId && stripTrackId !== trackId) {
            continue;
        }
        if (ungatedFeederTrackIds.has(stripTrackId)) {
            setTrackSoloGate(stripTrackId, false, {
                directOutputMuted: directOutputMutedTrackIds.has(stripTrackId),
                allowedSendBusIds: allowedSendBusIdsByTrackId.get(stripTrackId) ?? null,
            });
            continue;
        }
        setTrackSoloGate(stripTrackId, result.soloGatedTrackIds.has(stripTrackId));
    }
}

function refreshSavedGains(tracks: readonly Track[], trackIds: ReadonlySet<string> | undefined): void {
    if (!trackIds) {
        return;
    }
    // A static recall replaces the baseline that a PFL override will restore.
    for (const track of tracks) {
        if (trackIds.has(track.id) && savedGains.has(track.id)) {
            savedGains.set(track.id, track.gain);
        }
    }
}

export function applySoloLogic({
    applyActions = true,
    resetSavedGains = false,
    trackId,
    refreshSavedGainsFor,
}: ApplySoloLogicUseCaseInput = {}): void {
    if (resetSavedGains) {
        savedGains = new Map();
    }
    const state = getTrackStoreState();
    if (!state) {
        return;
    }

    refreshSavedGains(state.tracks, refreshSavedGainsFor);

    const liveStripTrackIds = new Set(
        state.tracks
            .filter(
                (track) =>
                    shouldCreateLiveTrackStrip(track, hostsPadOutputs) &&
                    state.tracks.filter((candidate) => candidate.id === track.id).length === 1
            )
            .map((track) => track.id)
    );
    const result = calculateSoloLogic({
        tracks: state.tracks,
        soloMode: soloModeStore.value?.soloMode ?? 'sip',
        savedGains,
        liveStripTrackIds,
    });

    if (applyActions) {
        applySoloEffects(result, liveStripTrackIds, trackId, refreshSavedGainsFor !== undefined);
    }

    savedGains = new Map(result.savedGains);
}
