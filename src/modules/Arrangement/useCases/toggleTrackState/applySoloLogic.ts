import { hostsPadOutputs, setTrackGain, setTrackMute, setTrackSoloGate } from '#/modules/AudioEngine/useCases';

import { applySoloLogic as calculateSoloLogic } from '../../services/applySoloLogic';
import { readLiveStripTrackIds } from '../../stores/liveStripTrackIds';
import { soloModeStore } from '../../stores/soloModeStore';
import { getTrackStoreState } from '../getTrackStoreState';

let unityHeldTrackIds: ReadonlySet<string> = new Set();

type ApplySoloLogicUseCaseInput = {
    applyActions?: boolean;
    resetSavedGains?: boolean;
    trackId?: string;
};

type ApplyStripActionsInput = {
    plan: ReturnType<typeof calculateSoloLogic>;
    applyActions: boolean;
    trackId: string | undefined;
};

/** Writes the planned strip actions and returns the unity holds still owed afterwards. */
function applyStripActions({ plan, applyActions, trackId }: ApplyStripActionsInput): ReadonlySet<string> {
    const nextUnityHeldTrackIds = new Set(plan.unityHeldTrackIds);
    for (const action of plan.actions) {
        if (!applyActions || (trackId && action.trackId !== trackId)) {
            // A fader gain that was not written back is still owed.
            if (action.type === 'setGain' && unityHeldTrackIds.has(action.trackId)) {
                nextUnityHeldTrackIds.add(action.trackId);
            }
            continue;
        }
        if (action.type === 'setGain') {
            setTrackGain(action.trackId, action.gain);
            continue;
        }

        setTrackMute(action.trackId, action.muted);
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

    const nextUnityHeldTrackIds = applyStripActions({ plan: result, applyActions, trackId });

    // FX-8 — the mute actions above cannot carry solo-in-place on their own. They
    // land on `postFaderGain`, which is downstream of the pre-fader send tap, so a
    // track solo had "muted" went on feeding its pre-fader sends into the return
    // buses — a solo that still played the reverb of everything it was isolating.
    // The gate closes the pre-fader tap instead, and is applied to every strip
    // track (not just the gated ones) so releasing a solo reopens the tap.
    if (applyActions) {
        for (const stripTrackId of liveStripTrackIds) {
            if (trackId && stripTrackId !== trackId) {
                continue;
            }
            setTrackSoloGate(stripTrackId, result.soloGatedTrackIds.has(stripTrackId));
        }
    }

    unityHeldTrackIds = nextUnityHeldTrackIds;
}
