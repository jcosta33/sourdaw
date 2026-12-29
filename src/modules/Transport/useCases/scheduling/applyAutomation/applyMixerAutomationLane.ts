import { type Track } from '#/modules/Arrangement/stores';
import { scheduleSendAutomation, scheduleTrackPan } from '#/modules/AudioEngine/useCases';
import { type AutomationLane } from '#/modules/Automation/stores';
import { fromStereoPan } from '#/utils/audioLevelLaw';

import { recordAppliedMixerValue } from './appliedMixerValues';
import { scheduleComposedTrackGainAutomation } from './scheduleComposedTrackGainAutomation';
import { scheduleVcaTrackGainAutomation } from './scheduleVcaTrackGainAutomation';

export type ApplyMixerAutomationLaneInput = {
    lane: AutomationLane;
    track: Track;
    value: number;
    sendBusId: string | null;
    now: number;
    tracks: readonly Track[] | undefined;
    compensationFor: (trackId: string) => number;
    gainAutomationTrackIds: Set<string>;
};

function followsMixerValues(track: Track): boolean {
    if (track.automationMode !== 'read') {
        return false;
    }
    return track.kind === 'audio' || track.kind === 'midi' || track.kind === 'bus';
}

export function applyMixerAutomationLane(input: ApplyMixerAutomationLaneInput): boolean {
    const { lane, track, value, sendBusId, now, tracks, compensationFor, gainAutomationTrackIds } = input;
    if (lane.parameterId === 'gain') {
        if (track.kind === 'vca') {
            scheduleVcaTrackGainAutomation({
                vcaTrack: track,
                tracks: tracks ?? [],
                value,
                minValue: lane.minValue,
                now,
                compensationFor,
                gainAutomationTrackIds,
            });
        } else {
            const gain = scheduleComposedTrackGainAutomation({
                trackId: lane.trackId,
                value,
                minValue: lane.minValue,
                time: now + compensationFor(lane.trackId),
            });
            gainAutomationTrackIds.add(lane.trackId);
            if (followsMixerValues(track)) {
                recordAppliedMixerValue(lane.trackId, 'gain', lane.id, gain);
            }
        }
        return true;
    }
    if (lane.parameterId === 'pan') {
        const pan = fromStereoPan(value);
        scheduleTrackPan(lane.trackId, pan, now + compensationFor(lane.trackId));
        if (followsMixerValues(track)) {
            recordAppliedMixerValue(lane.trackId, 'pan', lane.id, pan);
        }
        return true;
    }
    if (sendBusId !== null) {
        const send = track.sends.find((candidate) => candidate.busId === sendBusId);
        if (send) {
            scheduleSendAutomation(lane.trackId, sendBusId, value, now + compensationFor(lane.trackId));
        }
        return true;
    }
    return false;
}
