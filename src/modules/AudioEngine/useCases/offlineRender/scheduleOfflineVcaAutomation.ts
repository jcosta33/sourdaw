import { type Track } from '#/modules/Arrangement/stores';
import { getAutomationLaneCeiling } from '#/modules/Automation/useCases';

import { type AutomationLane } from '../../models/AutomationViewTypes';
import { scheduleTrackAutomation } from '../../repositories/offlineScheduler/automationScheduling';

import { type OfflineTrackStrip } from './types';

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
        for (const { track, strip, compensationDelaySec } of targetStrips) {
            if (track.vcaGroupId !== vcaTrack.id) {
                continue;
            }
            scheduleTrackAutomation({
                lanes: [...lanes],
                trackId: vcaTrack.id,
                trackGainNode: { gain: strip.vcaGainNode.gain },
                deviceEntries: [],
                durationSeconds,
                changes: [...changes],
                slewTickSeconds: 0.01,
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
