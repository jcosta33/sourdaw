import { type Track } from '#/modules/Arrangement/stores';
import { getAutomationLaneCeiling } from '#/modules/Automation/useCases';
import { type TempoMapStoreState } from '#/modules/Transport/stores';

import {
    type AudioGraphCommand,
    type AudioGraphParameterTarget,
    type AudioGraphParameterWrite,
} from '../../models/AudioGraphBackend';

import { automationWriteCommand } from './automationWriteCommand';
import { projectVcaAutomationWrites } from './projectVcaAutomationWrites';

export function projectOfflineVcaAutomationCommands(input: {
    allProjectTracks: readonly Track[];
    lanes: Parameters<typeof projectVcaAutomationWrites>[0]['lanes'];
    regionStartSeconds: number;
    durationSeconds: number;
    changes: TempoMapStoreState['changes'];
    projectBeatToSeconds: (beat: number) => number;
    sampleRate: number;
    slewTickSeconds: number;
}):
    | Readonly<{ outcome: 'converted'; commands: AudioGraphCommand[] }>
    | Readonly<{ outcome: 'declined'; reason: string }> {
    const vcaAutomation = projectVcaAutomationWrites({
        vcaTracks: input.allProjectTracks.filter((track) => track.kind === 'vca' && !track.disabled),
        lanes: input.lanes,
        regionStartSeconds: input.regionStartSeconds,
        durationSeconds: input.durationSeconds,
        changes: input.changes,
        projectBeatToSeconds: input.projectBeatToSeconds,
        sampleRate: input.sampleRate,
        slewTickSeconds: input.slewTickSeconds,
        resolveLaneCeiling: getAutomationLaneCeiling,
    });
    if (vcaAutomation.outcome === 'declined') {
        return { outcome: 'declined', reason: vcaAutomation.reason };
    }
    const commands: AudioGraphCommand[] = [];
    for (const { target, writes } of vcaAutomation.entries) {
        commands.push(
            ...writes.map((write: AudioGraphParameterWrite) =>
                automationWriteCommand(target as AudioGraphParameterTarget, write)
            )
        );
    }
    return { outcome: 'converted', commands };
}
