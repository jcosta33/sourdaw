import { hostsPadOutputs, setTrackGain, setTrackMute, setTrackSoloGate } from '#/modules/AudioEngine/useCases';

import { applySoloLogic as calculateSoloLogic } from '../../services/applySoloLogic';
import { soloModeStore } from '../../stores/soloModeStore';
import { shouldCreateLiveTrackStrip } from '../../stores/trackEligibility';
import { getTrackStoreState } from '../getTrackStoreState';

let savedGains = new Map<string, number>();

type ApplySoloLogicUseCaseInput = {
    applyActions?: boolean;
    resetSavedGains?: boolean;
    trackId?: string;
};

export function applySoloLogic({
    applyActions = true,
    resetSavedGains = false,
    trackId,
}: ApplySoloLogicUseCaseInput = {}): void {
    if (resetSavedGains) {
        savedGains = new Map();
    }
    const state = getTrackStoreState();
    if (!state) {
        return;
    }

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

    const nextSavedGains = new Map(result.savedGains);
    for (const action of result.actions) {
        if (!applyActions || (trackId && action.trackId !== trackId)) {
            // A fader gain that was not written back is still owed.
            const owedGain = savedGains.get(action.trackId);
            if (action.type === 'setGain' && owedGain !== undefined) {
                nextSavedGains.set(action.trackId, owedGain);
            }
            continue;
        }
        if (action.type === 'setGain') {
            setTrackGain(action.trackId, action.gain);
            continue;
        }

        setTrackMute(action.trackId, action.muted);
    }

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

    savedGains = nextSavedGains;
}
