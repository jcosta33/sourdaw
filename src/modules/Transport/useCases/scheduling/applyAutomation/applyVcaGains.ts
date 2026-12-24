import { deriveVcaMultiplier, getVcaGroupsState, trackStore } from '#/modules/Arrangement/stores';
import { setTrackVcaMultiplier as engineSetTrackVcaMultiplier } from '#/modules/AudioEngine/useCases';

/**
 * Drive each VCA-member track's dedicated post-fader `vcaGainNode` multiplier.
 * `automatedVcaTrackIds` contains any VCA track whose `gain` lane was written
 * this tick by `applyAutomation`; members controlled by those VCAs are skipped
 * so the two writers never race on `vcaGainNode`.
 */
export function applyVcaGains(automatedVcaTrackIds: ReadonlySet<string> = new Set()): void {
    const tracks = trackStore.value?.tracks;
    if (!tracks) {
        return;
    }
    const groups = getVcaGroupsState();
    for (const track of tracks) {
        if (track.kind === 'vca' || !track.vcaGroupId || track.muted || automatedVcaTrackIds.has(track.vcaGroupId)) {
            continue;
        }
        const multiplier = deriveVcaMultiplier({
            vcaGroupId: track.vcaGroupId,
            groups,
            tracks,
        });
        engineSetTrackVcaMultiplier(track.id, multiplier);
    }
}
