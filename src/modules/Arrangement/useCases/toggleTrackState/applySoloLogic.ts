import { hostsPadOutputs, setTrackGain, setTrackMute, setTrackSoloGate } from '#/modules/AudioEngine/useCases';

import { applySoloLogic as calculateSoloLogic, type ApplySoloLogicOutput } from '../../services/applySoloLogic';
import { readLiveStripTrackIds } from '../../stores/liveStripTrackIds';
import { soloModeStore } from '../../stores/soloModeStore';
import { getTrackStoreState } from '../getTrackStoreState';

let unityHeldTrackIds: ReadonlySet<string> = new Set();

type ApplySoloLogicUseCaseInput = {
    applyActions?: boolean;
    resetSavedGains?: boolean;
    trackId?: string;
};

function applySoloEffects(
    result: ApplySoloLogicOutput,
    liveStripTrackIds: ReadonlySet<string>,
    trackId: string | undefined
): void {
    const { ungatedFeederTrackIds, feederMutedByTrackId, directOutputMutedTrackIds, allowedSendBusIdsByTrackId } =
        result.sendAudition;

    for (const action of result.actions) {
        if (trackId && action.trackId !== trackId) {
            continue;
        }
        if (action.type === 'setGain') {
            setTrackGain(action.trackId, action.gain);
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

type ApplyStripActionsInput = {
    plan: ApplySoloLogicOutput;
    applyActions: boolean;
    trackId: string | undefined;
    liveStripTrackIds: ReadonlySet<string>;
};

/** Applies the planned strip effects and returns the unity holds still owed afterwards. */
function applyStripActions({
    plan,
    applyActions,
    trackId,
    liveStripTrackIds,
}: ApplyStripActionsInput): ReadonlySet<string> {
    const nextUnityHeldTrackIds = new Set(plan.unityHeldTrackIds);
    if (applyActions) {
        applySoloEffects(plan, liveStripTrackIds, trackId);
    }
    for (const action of plan.actions) {
        if (action.type !== 'setGain') {
            continue;
        }
        const skipped = !applyActions || (trackId !== undefined && action.trackId !== trackId);
        if (skipped && unityHeldTrackIds.has(action.trackId)) {
            // The fader gain was not written back, so this hold is still owed.
            nextUnityHeldTrackIds.add(action.trackId);
        }
    }
    return nextUnityHeldTrackIds;
}

export function applySoloLogic({
    applyActions = true,
    resetSavedGains = false,
    trackId,
}: ApplySoloLogicUseCaseInput = {}): void {
    if (resetSavedGains) {
        unityHeldTrackIds = new Set();
    }
    const state = getTrackStoreState();
    if (!state) {
        return;
    }

    const liveStripTrackIds = readLiveStripTrackIds(state.tracks, hostsPadOutputs);
    const result = calculateSoloLogic({
        tracks: state.tracks,
        soloMode: soloModeStore.value?.soloMode ?? 'sip',
        unityHeldTrackIds,
        liveStripTrackIds,
    });

    const nextUnityHeldTrackIds = applyStripActions({ plan: result, applyActions, trackId, liveStripTrackIds });
    unityHeldTrackIds = nextUnityHeldTrackIds;
}
