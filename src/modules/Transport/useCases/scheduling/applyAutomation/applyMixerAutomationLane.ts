import { getTrackEligibility, type Track } from '#/modules/Arrangement/stores';
import { scheduleSendAutomation, scheduleTrackPan } from '#/modules/AudioEngine/useCases';
import { type AutomationLane } from '#/modules/Automation/stores';
import { fromStereoPan } from '#/utils/audioLevelLaw';

import { automationState } from './automationState';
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
    return track.kind !== 'master' && getTrackEligibility(track.kind).createsLiveStrip;
}

export function applyMixerAutomationLane(input: ApplyMixerAutomationLaneInput): boolean {
    const { lane, track, value, sendBusId, now, tracks, compensationFor, gainAutomationTrackIds } = input;
    if (lane.parameterId === 'gain') {
        if (track.kind === 'vca') {
            const gain = scheduleVcaTrackGainAutomation({
                vcaTrack: track,
                tracks: tracks ?? [],
                value,
                minValue: lane.minValue,
                now,
                compensationFor,
                gainAutomationTrackIds,
            });
            if (gain !== null && track.automationMode === 'read') {
                automationState.appliedMixerGains.set(lane.trackId, gain);
            }
        } else {
            const gain = scheduleComposedTrackGainAutomation({
                trackId: lane.trackId,
                value,
                minValue: lane.minValue,
                time: now + compensationFor(lane.trackId),
            });
            gainAutomationTrackIds.add(lane.trackId);
            if (followsMixerValues(track)) {
                automationState.appliedMixerGains.set(lane.trackId, gain);
            }
        }
        return true;
    }
    if (lane.parameterId === 'pan') {
        const pan = fromStereoPan(value);
        scheduleTrackPan(lane.trackId, pan, now + compensationFor(lane.trackId));
        if (followsMixerValues(track)) {
            automationState.appliedMixerPans.set(lane.trackId, pan);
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
