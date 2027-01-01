import { type Track } from '#/modules/Arrangement/stores';
import { scheduleTrackVcaMultiplier } from '#/modules/AudioEngine/useCases';
import { dbToGain } from '#/utils/audioLevelLaw';

export function scheduleVcaTrackGainAutomation(input: {
    vcaTrack: Track;
    tracks: readonly Track[];
    value: number;
    minValue: number;
    now: number;
    compensationFor: (trackId: string) => number;
    gainAutomationTrackIds: Set<string>;
}): number | null {
    const { vcaTrack, tracks, value, minValue, now, compensationFor, gainAutomationTrackIds } = input;
    if (vcaTrack.disabled) {
        return null;
    }
    const linearGain = minValue < 0 ? dbToGain(value) : value;
    for (const member of tracks) {
        if (member.kind !== 'vca' && member.vcaGroupId === vcaTrack.id) {
            scheduleTrackVcaMultiplier(member.id, linearGain, now + compensationFor(member.id));
        }
    }
    gainAutomationTrackIds.add(vcaTrack.id);
    return linearGain;
}
