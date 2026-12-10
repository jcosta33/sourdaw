import { createAutomationLane, restoreAutomationSnapshot } from '#/modules/Automation/useCases';

import type { Track } from '#/modules/Arrangement/stores';
import type { ConcretePulseTracks } from './createConcretePulseTracks';

type AutomationLane = ReturnType<typeof createAutomationLane>;
type AutomationPoint = AutomationLane['points'][number];

type AutomationInput = {
    track: Track;
    parameterId: string;
    parameterName: string;
    minValue: number;
    maxValue: number;
    points: AutomationPoint[];
};

function automation(input: AutomationInput): AutomationLane {
    const lane = createAutomationLane(
        input.track.id,
        input.parameterId,
        input.parameterName,
        input.minValue,
        input.maxValue
    );
    return Object.assign(lane, { points: input.points });
}

function sequenceAutomation(track: Track): AutomationLane[] {
    return [
        automation({
            track,
            parameterId: 'filterCutoff',
            parameterName: 'Sequence Filter',
            minValue: 120,
            maxValue: 12000,
            points: [
                { beat: 0, value: 520, curve: 'linear', tension: 0 },
                { beat: 32, value: 900, curve: 'exponential', tension: 0.3 },
                { beat: 96, value: 2800, curve: 'exponential', tension: 0.32 },
                { beat: 124, value: 7200, curve: 'exponential', tension: 0.35 },
                { beat: 128, value: 620, curve: 'step', tension: 0 },
                { beat: 160, value: 760, curve: 'linear', tension: 0 },
                { beat: 172, value: 7800, curve: 'exponential', tension: 0.4 },
                { beat: 176, value: 3600, curve: 'step', tension: 0 },
                { beat: 240, value: 6200, curve: 'smooth', tension: 0.3 },
                { beat: 272, value: 2400, curve: 'linear', tension: 0 },
                { beat: 312, value: 680, curve: 'exponential', tension: 0.3 },
                { beat: 320, value: 480, curve: 'linear', tension: 0 },
            ],
        }),
        automation({
            track,
            parameterId: 'gain',
            parameterName: 'Sequence Level',
            minValue: 0,
            maxValue: 1,
            points: [
                { beat: 0, value: 0.36, curve: 'linear', tension: 0 },
                { beat: 96, value: 0.46, curve: 'smooth', tension: 0.25 },
                { beat: 128, value: 0.28, curve: 'linear', tension: 0 },
                { beat: 176, value: 0.5, curve: 'linear', tension: 0 },
                { beat: 304, value: 0.4, curve: 'smooth', tension: 0.25 },
                { beat: 320, value: 0.24, curve: 'linear', tension: 0 },
            ],
        }),
    ];
}

function instrumentAutomation(tracks: ConcretePulseTracks): AutomationLane[] {
    return [
        automation({
            track: tracks.bass,
            parameterId: 'gain',
            parameterName: 'Bass Level',
            minValue: 0,
            maxValue: 1,
            points: [
                { beat: 0, value: 0, curve: 'linear', tension: 0 },
                { beat: 28, value: 0, curve: 'linear', tension: 0 },
                { beat: 32, value: 0.72, curve: 'linear', tension: 0 },
                { beat: 124, value: 0.78, curve: 'smooth', tension: 0.2 },
                { beat: 128, value: 0, curve: 'step', tension: 0 },
                { beat: 172, value: 0, curve: 'linear', tension: 0 },
                { beat: 176, value: 0.82, curve: 'linear', tension: 0 },
                { beat: 304, value: 0.72, curve: 'linear', tension: 0 },
                { beat: 312, value: 0, curve: 'linear', tension: 0 },
                { beat: 320, value: 0, curve: 'linear', tension: 0 },
            ],
        }),
        automation({
            track: tracks.dubChords,
            parameterId: 'gain',
            parameterName: 'Chord Level',
            minValue: 0,
            maxValue: 1,
            points: [
                { beat: 0, value: 0, curve: 'linear', tension: 0 },
                { beat: 32, value: 0.42, curve: 'linear', tension: 0 },
                { beat: 96, value: 0.5, curve: 'smooth', tension: 0.25 },
                { beat: 128, value: 0.46, curve: 'linear', tension: 0 },
                { beat: 176, value: 0.56, curve: 'linear', tension: 0 },
                { beat: 304, value: 0.4, curve: 'smooth', tension: 0.25 },
                { beat: 320, value: 0.2, curve: 'linear', tension: 0 },
            ],
        }),
        automation({
            track: tracks.atmosphere,
            parameterId: 'filterCutoff',
            parameterName: 'Warehouse Filter',
            minValue: 200,
            maxValue: 10000,
            points: [
                { beat: 0, value: 700, curve: 'linear', tension: 0 },
                { beat: 96, value: 1500, curve: 'smooth', tension: 0.25 },
                { beat: 128, value: 2400, curve: 'exponential', tension: 0.3 },
                { beat: 160, value: 4200, curve: 'exponential', tension: 0.35 },
                { beat: 176, value: 1100, curve: 'step', tension: 0 },
                { beat: 272, value: 1600, curve: 'smooth', tension: 0.25 },
                { beat: 320, value: 600, curve: 'linear', tension: 0 },
            ],
        }),
        automation({
            track: tracks.metal,
            parameterId: 'gain',
            parameterName: 'Metal Level',
            minValue: 0,
            maxValue: 1,
            points: [
                { beat: 0, value: 0, curve: 'linear', tension: 0 },
                { beat: 64, value: 0.34, curve: 'linear', tension: 0 },
                { beat: 128, value: 0.26, curve: 'linear', tension: 0 },
                { beat: 176, value: 0.42, curve: 'linear', tension: 0 },
                { beat: 304, value: 0.3, curve: 'smooth', tension: 0.25 },
                { beat: 320, value: 0.12, curve: 'linear', tension: 0 },
            ],
        }),
    ];
}

function delayAutomation(track: Track): AutomationLane {
    return automation({
        track,
        parameterId: 'feedback',
        parameterName: 'Delay Feedback',
        minValue: 0,
        maxValue: 0.85,
        points: [
            { beat: 0, value: 0.36, curve: 'linear', tension: 0 },
            { beat: 124, value: 0.58, curve: 'smooth', tension: 0.3 },
            { beat: 128, value: 0.64, curve: 'step', tension: 0 },
            { beat: 172, value: 0.72, curve: 'exponential', tension: 0.3 },
            { beat: 176, value: 0.4, curve: 'step', tension: 0 },
            { beat: 320, value: 0.32, curve: 'linear', tension: 0 },
        ],
    });
}

export function restoreConcretePulseAutomation(tracks: ConcretePulseTracks): void {
    restoreAutomationSnapshot({
        lanes: [
            ...sequenceAutomation(tracks.sequence),
            ...instrumentAutomation(tracks),
            delayAutomation(tracks.delayBus),
        ],
    });
}
