import { type Track } from '#/modules/Arrangement/stores';
import { getAutomationLaneCeiling } from '#/modules/Automation/useCases';

import { type AutomationLane } from '../../models/AutomationViewTypes';
import { scheduleTrackAutomation } from '../../repositories/offlineScheduler/automationScheduling';

import { createAutomationRecorder } from './createAutomationRecorder';
import { REFUSE_DEVICE_AUTOMATION } from './projectStripAutomationWrites';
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
    slewTickSeconds?: number;
}>;

function hasEnabledVcaGainLane(vcaTrackId: string, lanes: readonly AutomationLane[]): boolean {
    return lanes.some(
        (lane) =>
            lane.trackId === vcaTrackId &&
            lane.parameterId === 'gain' &&
            lane.enabled !== false &&
            (lane.points.length > 0 || lane.linkedLaneId !== undefined)
    );
}

function scheduleSingleVcaTrack(input: {
    vcaTrackId: string;
    targetStrips: ScheduleOfflineVcaAutomationInput['targetStrips'];
    lanes: readonly AutomationLane[];
    durationSeconds: number;
    changes: readonly { beat: number; tempo: number }[];
    slewTickSeconds: number;
    regionStartSeconds: number;
    projectBeatToSeconds: (beat: number) => number;
    sampleRate: number;
}): void {
    const {
        vcaTrackId,
        targetStrips,
        lanes,
        durationSeconds,
        changes,
        slewTickSeconds,
        regionStartSeconds,
        projectBeatToSeconds,
        sampleRate,
    } = input;
    // Keep only `gain` lanes for the VCA track itself while preserving
    // other tracks' lanes so linked leader lanes still resolve.
    const vcaGainLanes = lanes.filter((lane) => lane.trackId !== vcaTrackId || lane.parameterId === 'gain');
    for (const { track, strip, compensationDelaySec } of targetStrips) {
        if (track.vcaGroupId !== vcaTrackId) {
            continue;
        }
        const panRecorder = createAutomationRecorder();
        scheduleTrackAutomation({
            lanes: vcaGainLanes,
            trackId: vcaTrackId,
            trackGainNode: { gain: strip.vcaGainNode.gain },
            trackPanNode: { pan: panRecorder.param },
            deviceEntries: [],
            deviceParameterLaw: REFUSE_DEVICE_AUTOMATION,
            durationSeconds,
            changes: [...changes],
            slewTickSeconds,
            regionStartSeconds,
            projectBeatToSeconds,
            sampleRate,
            compensationDelaySec,
            vcaMultiplier: 1,
            resolveLaneCeiling: getAutomationLaneCeiling,
        });
    }
}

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
        if (!hasEnabledVcaGainLane(vcaTrack.id, lanes)) {
            continue;
        }
        if (cachedRegionStartSeconds === undefined) {
            cachedRegionStartSeconds = projectBeatToSeconds(regionStartBeat);
        }
        scheduleSingleVcaTrack({
            vcaTrackId: vcaTrack.id,
            targetStrips,
            lanes,
            durationSeconds,
            changes,
            slewTickSeconds,
            regionStartSeconds: cachedRegionStartSeconds,
            projectBeatToSeconds,
            sampleRate,
        });
    }
}
