import { type Track } from '#/modules/Arrangement/stores';

import { type AudioGraphParameterWrite } from '../../models/AudioGraphBackend';
import { type AutomationLane } from '../../models/AutomationViewTypes';
import { scheduleTrackAutomation } from '../../repositories/offlineScheduler/automationScheduling';

import { convertRecordedAutomationEvents } from './convertRecordedAutomationEvents';
import { createAutomationRecorder } from './createAutomationRecorder';
import {
    REFUSE_DEVICE_AUTOMATION,
    type StripAutomationWritesEntry,
    type StripAutomationWritesInput,
} from './projectStripAutomationWrites';

export type ProjectVcaAutomationWritesInput = Readonly<{
    vcaTracks: readonly Track[];
    lanes: readonly AutomationLane[];
    regionStartSeconds: number;
    durationSeconds: number;
    changes: readonly { beat: number; tempo: number }[];
    projectBeatToSeconds: (beat: number) => number;
    sampleRate: number;
    slewTickSeconds: number;
    resolveLaneCeiling: StripAutomationWritesInput['resolveLaneCeiling'];
}>;

export type ProjectVcaAutomationWritesResult =
    | Readonly<{ outcome: 'converted'; entries: readonly StripAutomationWritesEntry[] }>
    | Readonly<{ outcome: 'declined'; trackId: string; reason: string }>;

/**
 * Project active canonical VCA tracks' `gain` automation lanes onto
 * `{ kind: 'vca-fader', vcaId }` writes (`step` / `ramp-to`, 0 PDC delay).
 */
export function projectVcaAutomationWrites(input: ProjectVcaAutomationWritesInput): ProjectVcaAutomationWritesResult {
    const {
        vcaTracks,
        lanes,
        regionStartSeconds,
        durationSeconds,
        changes,
        projectBeatToSeconds,
        sampleRate,
        slewTickSeconds,
        resolveLaneCeiling,
    } = input;

    const entries: StripAutomationWritesEntry[] = [];
    for (const vcaTrack of vcaTracks) {
        if (vcaTrack.kind !== 'vca' || vcaTrack.disabled || vcaTrack.automationMode === 'off') {
            continue;
        }
        const gainRecorder = createAutomationRecorder();
        const panRecorder = createAutomationRecorder();
        const vcaGainLanes = lanes.filter((lane) => lane.trackId !== vcaTrack.id || lane.parameterId === 'gain');
        scheduleTrackAutomation({
            lanes: vcaGainLanes,
            trackId: vcaTrack.id,
            trackGainNode: { gain: gainRecorder.param },
            trackPanNode: { pan: panRecorder.param },
            deviceEntries: [],
            deviceParameterLaw: REFUSE_DEVICE_AUTOMATION,
            durationSeconds,
            changes: [...changes],
            slewTickSeconds,
            regionStartSeconds,
            projectBeatToSeconds,
            sampleRate,
            compensationDelaySec: 0,
            vcaMultiplier: 1,
            resolveLaneCeiling,
        });
        const converted = convertRecordedAutomationEvents({
            events: gainRecorder.events,
            sampleRate,
            valueToSeam: (value) => value,
        });
        if (converted.outcome === 'declined') {
            return {
                outcome: 'declined',
                trackId: vcaTrack.id,
                reason: `automation on VCA track "${vcaTrack.name}": ${converted.reason}`,
            };
        }
        if (converted.writes.length > 0) {
            const writes: readonly AudioGraphParameterWrite[] = converted.writes;
            entries.push({
                target: { kind: 'vca-fader', vcaId: vcaTrack.id },
                writes,
            });
        }
    }

    return { outcome: 'converted', entries };
}
