import { type Track } from '#/modules/Arrangement/stores';
import { getAutomationLaneCeiling } from '#/modules/Automation/useCases';

import { type AutomationLane } from '../../models/AutomationViewTypes';
import { scheduleTrackAutomation } from '../../repositories/offlineScheduler/automationScheduling';

import { REFUSE_DEVICE_AUTOMATION } from './projectStripAutomationWrites';
import { type OfflineTrackStrip } from './types';

const NOOP_AUDIO_PARAM = {
    value: 0,
    setValueAtTime() {},
    linearRampToValueAtTime() {},
    setTargetAtTime() {},
    cancelScheduledValues() {},
} as unknown as AudioParam;

const NOOP_TRACK_PAN_NODE = { pan: NOOP_AUDIO_PARAM };

export type ScheduleOfflineVcaAutomationInput = Readonly<{
    projectTracks: readonly Track[];
    targetStrips: readonly Readonly<{
        track: Track;
        strip: OfflineTrackStrip;
        compensationDelaySec: number;
    }>[];
    lanes: readonly AutomationLane[];
    durationSeconds: number;
    changes: readonly { beat: number; tempo: number }[];
    regionStartBeat?: number;
    projectBeatToSeconds: (beat: number) => number;
    sampleRate: number;
    slewTickSeconds?: number;
}>;

/**
 * Schedule active canonical VCA tracks' `gain` automation lanes onto each
 * assigned strip's dedicated post-fader `vcaGainNode`.
 */
export function scheduleOfflineVcaAutomation(input: ScheduleOfflineVcaAutomationInput): void {
    const {
        projectTracks,
        targetStrips,
        lanes,
        durationSeconds,
        changes,
        regionStartBeat = 0,
        projectBeatToSeconds,
        sampleRate,
        slewTickSeconds = 0.01,
    } = input;
    if (lanes.length === 0 || targetStrips.length === 0) {
        return;
    }

    let cachedRegionStartSeconds: number | undefined;
    for (const vcaTrack of projectTracks) {
        if (vcaTrack.kind !== 'vca' || vcaTrack.disabled || vcaTrack.automationMode === 'off') {
            continue;
        }
        const hasGainLane = lanes.some(
            (lane) =>
                lane.trackId === vcaTrack.id &&
                lane.parameterId === 'gain' &&
                lane.enabled !== false &&
                (lane.points.length > 0 || lane.linkedLaneId !== undefined)
        );
        if (!hasGainLane) {
            continue;
        }
        if (cachedRegionStartSeconds === undefined) {
            cachedRegionStartSeconds = projectBeatToSeconds(regionStartBeat);
        }
        // Keep only `gain` lanes for the VCA track itself while preserving
        // other tracks' lanes so linked leader lanes still resolve.
        const vcaGainLanes = lanes.filter((lane) => lane.trackId !== vcaTrack.id || lane.parameterId === 'gain');
        for (const { track, strip, compensationDelaySec } of targetStrips) {
            if (track.vcaGroupId !== vcaTrack.id) {
                continue;
            }
            scheduleTrackAutomation({
                lanes: vcaGainLanes,
                trackId: vcaTrack.id,
                trackGainNode: { gain: strip.vcaGainNode.gain },
                trackPanNode: NOOP_TRACK_PAN_NODE,
                deviceEntries: [],
                deviceParameterLaw: REFUSE_DEVICE_AUTOMATION,
                durationSeconds,
                changes: [...changes],
                slewTickSeconds,
                regionStartSeconds: cachedRegionStartSeconds,
                projectBeatToSeconds,
                sampleRate,
                compensationDelaySec,
                vcaMultiplier: 1,
                resolveLaneCeiling: getAutomationLaneCeiling,
            });
        }
    }
}
