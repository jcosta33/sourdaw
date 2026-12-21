import { createAutomationLane, restoreAutomationSnapshot } from '#/modules/Automation/useCases';

import { FINAL_TWO_BARS_START, PERCUSSION_ENTRANCE, SECTION, TOTAL_BEATS } from './concretePulseConstants';
import { createConcretePulseShowcaseAutomation } from './createConcretePulseShowcaseAutomation';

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
                { beat: SECTION.intro, value: 520, curve: 'linear', tension: 0 },
                { beat: SECTION.groove, value: 900, curve: 'exponential', tension: 0.3 },
                { beat: SECTION.lift, value: 2800, curve: 'exponential', tension: 0.32 },
                { beat: 124, value: 7200, curve: 'exponential', tension: 0.35 },
                { beat: SECTION.breakdown, value: 620, curve: 'step', tension: 0 },
                { beat: SECTION.ignition, value: 760, curve: 'linear', tension: 0 },
                { beat: 172, value: 7800, curve: 'exponential', tension: 0.4 },
                { beat: SECTION.final, value: 3600, curve: 'step', tension: 0 },
                { beat: 240, value: 6200, curve: 'smooth', tension: 0.3 },
                { beat: SECTION.outro, value: 2400, curve: 'linear', tension: 0 },
                { beat: FINAL_TWO_BARS_START, value: 680, curve: 'exponential', tension: 0.3 },
                { beat: TOTAL_BEATS, value: 480, curve: 'linear', tension: 0 },
            ],
        }),
        automation({
            track,
            parameterId: 'gain',
            parameterName: 'Sequence Level',
            minValue: 0,
            maxValue: 1,
            points: [
                { beat: SECTION.intro, value: 0.36, curve: 'linear', tension: 0 },
                { beat: SECTION.lift, value: 0.46, curve: 'smooth', tension: 0.25 },
                { beat: SECTION.breakdown, value: 0.28, curve: 'linear', tension: 0 },
                { beat: SECTION.final, value: 0.5, curve: 'linear', tension: 0 },
                { beat: SECTION.outro, value: 0.4, curve: 'smooth', tension: 0.25 },
                { beat: TOTAL_BEATS, value: 0.24, curve: 'linear', tension: 0 },
            ],
        }),
    ];
}

function bassAutomation(track: Track): AutomationLane {
    return automation({
        track,
        parameterId: 'gain',
        parameterName: 'Bass Level',
        minValue: 0,
        maxValue: 1,
        points: [
            { beat: SECTION.intro, value: 0, curve: 'linear', tension: 0 },
            { beat: 28, value: 0, curve: 'linear', tension: 0 },
            { beat: SECTION.groove, value: 0.72, curve: 'linear', tension: 0 },
            { beat: 124, value: 0.78, curve: 'smooth', tension: 0.2 },
            { beat: SECTION.breakdown, value: 0, curve: 'step', tension: 0 },
            { beat: 172, value: 0, curve: 'linear', tension: 0 },
            { beat: SECTION.final, value: 0.82, curve: 'linear', tension: 0 },
            { beat: SECTION.outro, value: 0.72, curve: 'linear', tension: 0 },
            { beat: FINAL_TWO_BARS_START, value: 0, curve: 'linear', tension: 0 },
            { beat: TOTAL_BEATS, value: 0, curve: 'linear', tension: 0 },
        ],
    });
}

function chordAutomation(track: Track): AutomationLane {
    return automation({
        track,
        parameterId: 'gain',
        parameterName: 'Chord Level',
        minValue: 0,
        maxValue: 1,
        points: [
            { beat: SECTION.intro, value: 0, curve: 'linear', tension: 0 },
            { beat: SECTION.groove, value: 0.42, curve: 'linear', tension: 0 },
            { beat: SECTION.lift, value: 0.5, curve: 'smooth', tension: 0.25 },
            { beat: SECTION.breakdown, value: 0.46, curve: 'linear', tension: 0 },
            { beat: SECTION.final, value: 0.56, curve: 'linear', tension: 0 },
            { beat: SECTION.outro, value: 0.4, curve: 'smooth', tension: 0.25 },
            { beat: TOTAL_BEATS, value: 0.2, curve: 'linear', tension: 0 },
        ],
    });
}

function atmosphereAutomation(track: Track): AutomationLane {
    return automation({
        track,
        parameterId: 'filterCutoff',
        parameterName: 'Warehouse Filter',
        minValue: 200,
        maxValue: 10000,
        points: [
            { beat: SECTION.intro, value: 700, curve: 'linear', tension: 0 },
            { beat: SECTION.lift, value: 1500, curve: 'smooth', tension: 0.25 },
            { beat: SECTION.breakdown, value: 2400, curve: 'exponential', tension: 0.3 },
            { beat: SECTION.ignition, value: 4200, curve: 'exponential', tension: 0.35 },
            { beat: SECTION.final, value: 1100, curve: 'step', tension: 0 },
            { beat: SECTION.outro, value: 1600, curve: 'smooth', tension: 0.25 },
            { beat: TOTAL_BEATS, value: 600, curve: 'linear', tension: 0 },
        ],
    });
}

function metalAutomation(track: Track): AutomationLane {
    return automation({
        track,
        parameterId: 'gain',
        parameterName: 'Metal Level',
        minValue: 0,
        maxValue: 1,
        points: [
            { beat: SECTION.intro, value: 0, curve: 'linear', tension: 0 },
            { beat: PERCUSSION_ENTRANCE, value: 0.34, curve: 'linear', tension: 0 },
            { beat: SECTION.breakdown, value: 0.26, curve: 'linear', tension: 0 },
            { beat: SECTION.final, value: 0.42, curve: 'linear', tension: 0 },
            { beat: SECTION.outro, value: 0.3, curve: 'smooth', tension: 0.25 },
            { beat: TOTAL_BEATS, value: 0.12, curve: 'linear', tension: 0 },
        ],
    });
}

function instrumentAutomation(tracks: ConcretePulseTracks): AutomationLane[] {
    return [
        bassAutomation(tracks.bass),
        chordAutomation(tracks.dubChords),
        atmosphereAutomation(tracks.atmosphere),
        metalAutomation(tracks.metal),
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
            { beat: SECTION.intro, value: 0.36, curve: 'linear', tension: 0 },
            { beat: 124, value: 0.58, curve: 'smooth', tension: 0.3 },
            { beat: SECTION.breakdown, value: 0.64, curve: 'step', tension: 0 },
            { beat: 172, value: 0.72, curve: 'exponential', tension: 0.3 },
            { beat: SECTION.final, value: 0.4, curve: 'step', tension: 0 },
            { beat: TOTAL_BEATS, value: 0.32, curve: 'linear', tension: 0 },
        ],
    });
}

export function restoreConcretePulseAutomation(tracks: ConcretePulseTracks, masterWidthDeviceId: string): void {
    restoreAutomationSnapshot({
        lanes: [
            ...sequenceAutomation(tracks.sequence),
            ...instrumentAutomation(tracks),
            delayAutomation(tracks.delayBus),
            ...createConcretePulseShowcaseAutomation(tracks),
            automation({
                track: tracks.masterTrack,
                parameterId: `${masterWidthDeviceId}:width-amount`,
                parameterName: 'Master Width',
                minValue: 0,
                maxValue: 2,
                points: [
                    { beat: SECTION.intro, value: 1, curve: 'linear', tension: 0 },
                    { beat: SECTION.breakdown, value: 1.25, curve: 'smooth', tension: 0.3 },
                    { beat: SECTION.final, value: 1.1, curve: 'step', tension: 0 },
                    { beat: SECTION.redline, value: 1.35, curve: 'smooth', tension: 0.3 },
                    { beat: TOTAL_BEATS, value: 0.9, curve: 'linear', tension: 0 },
                ],
            }),
        ],
    });
}
