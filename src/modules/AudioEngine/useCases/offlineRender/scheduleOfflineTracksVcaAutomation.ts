import { type Track } from '#/modules/Arrangement/stores';
import { automationStore } from '#/modules/Automation/stores';

import { type AutomationLane } from '../../models/AutomationViewTypes';
import { type OfflinePpqEndpointProjector } from '../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';
import { getCompensationDelay } from '../latencyCompensation/compensation/getCompensationDelay';
import { type LatencyCompensationInput } from '../latencyCompensation/compensation/LatencyCompensationInput';

import { scheduleOfflineVcaAutomation } from './scheduleOfflineVcaAutomation';
import { type OfflineTrackStrip } from './types';

export type ScheduleOfflineTracksVcaAutomationInput = Readonly<{
    projectTracks: readonly Track[];
    tracks: readonly Track[];
    trackStripsById: ReadonlyMap<string, OfflineTrackStrip>;
    excludeTrackId?: string;
    excludeTarget?: Readonly<{ trackId: string; includeVca: boolean; includeAutomation: boolean }>;
    captured?: Readonly<{
        automationLanes?: readonly AutomationLane[];
        latency?: LatencyCompensationInput;
    }>;
    lanes?: readonly AutomationLane[];
    latency?: LatencyCompensationInput;
    durationSeconds: number;
    defaultTempo: number;
    changes: Parameters<OfflinePpqEndpointProjector>[0]['changes'];
    regionStartBeat?: number;
    projectPpqEndpoints: OfflinePpqEndpointProjector;
    sampleRate: number;
    warmupDelaySeconds?: number;
}>;

function resolveExcludedTrackId(input: ScheduleOfflineTracksVcaAutomationInput): string | undefined {
    if (input.excludeTrackId !== undefined) {
        return input.excludeTrackId;
    }
    if (!input.excludeTarget || (input.excludeTarget.includeVca && input.excludeTarget.includeAutomation)) {
        return undefined;
    }
    return input.excludeTarget.trackId;
}

export function scheduleOfflineTracksVcaAutomation(input: ScheduleOfflineTracksVcaAutomationInput): void {
    const {
        projectTracks,
        tracks,
        trackStripsById,
        captured,
        lanes = captured?.automationLanes ?? automationStore.value?.lanes ?? [],
        latency = captured?.latency,
        durationSeconds,
        defaultTempo,
        changes,
        regionStartBeat = 0,
        projectPpqEndpoints,
        sampleRate,
        warmupDelaySeconds = 0,
    } = input;
    if (lanes.length === 0 || !projectTracks.some((track) => track.kind === 'vca' && !track.disabled)) {
        return;
    }

    const effectiveExcludeTrackId = resolveExcludedTrackId(input);
    const targetStrips = tracks.flatMap((track) => {
        if (effectiveExcludeTrackId !== undefined && track.id === effectiveExcludeTrackId) {
            return [];
        }
        const strip = trackStripsById.get(track.id);
        if (!strip) {
            return [];
        }
        return [
            {
                track,
                strip,
                compensationDelaySec:
                    (latency ? getCompensationDelay(track.id, undefined, undefined, latency) : 0) + warmupDelaySeconds,
            },
        ];
    });
    function projectBeatToSeconds(beat: number): number {
        return projectPpqEndpoints({ startPpq: beat, endPpq: beat, defaultTempo, sampleRate, changes }).startSeconds;
    }
    scheduleOfflineVcaAutomation({
        projectTracks,
        targetStrips,
        lanes,
        durationSeconds,
        changes,
        regionStartBeat,
        projectBeatToSeconds,
        sampleRate,
    });
}
