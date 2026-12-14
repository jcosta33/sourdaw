import { createAutomationLane, restoreAutomationSnapshot } from '#/modules/Automation/useCases';

import { SECTION } from './amberCrumbConstants';

import type { Track } from '#/modules/Arrangement/stores';
import type { AmberCrumbTracks } from './createAmberCrumbTracks';

type AutomationLane = ReturnType<typeof createAutomationLane>;

type AutomationInput = {
    track: Track;
    parameterId: string;
    parameterName: string;
    minValue: number;
    maxValue: number;
    points: readonly (readonly [number, number])[];
};

function automation(input: AutomationInput): AutomationLane {
    const lane = createAutomationLane(
        input.track.id,
        input.parameterId,
        input.parameterName,
        input.minValue,
        input.maxValue
    );
    return Object.assign(lane, {
        points: input.points.map(([beat, value]) => ({ beat, value, curve: 'linear' as const, tension: 0 })),
    });
}

function levelAutomation(track: Track, parameterName: string, points: AutomationInput['points']): AutomationLane {
    return automation({ track, parameterId: 'gain', parameterName, minValue: 0, maxValue: 1.2, points });
}

function busLevelAutomation(tracks: AmberCrumbTracks): AutomationLane[] {
    return [
        levelAutomation(tracks.drumsBus, 'Drum Pocket Level', [
            [SECTION.rainIntro, 0.42],
            [SECTION.pocketA, 0.72],
            [SECTION.lanternHook, 0.82],
            [SECTION.tapeBreak, 0.48],
            [SECTION.finalPocket, 0.86],
            [SECTION.fadeOutro, 0.46],
            [SECTION.end, 0.2],
        ]),
        levelAutomation(tracks.keysBus, 'Keys Warmth Level', [
            [SECTION.rainIntro, 0.68],
            [SECTION.pocketA, 0.64],
            [SECTION.lanternHook, 0.76],
            [SECTION.tapeBreak, 0.7],
            [SECTION.finalPocket, 0.8],
            [SECTION.fadeOutro, 0.62],
            [SECTION.end, 0.3],
        ]),
        levelAutomation(tracks.textureBus, 'Texture Haze Level', [
            [SECTION.rainIntro, 0.58],
            [SECTION.pocketA, 0.4],
            [SECTION.lanternHook, 0.64],
            [SECTION.tapeBreak, 0.74],
            [SECTION.finalPocket, 0.66],
            [SECTION.fadeOutro, 0.6],
            [SECTION.end, 0.28],
        ]),
    ];
}

function performanceAutomation(tracks: AmberCrumbTracks): AutomationLane[] {
    return [
        automation({
            track: tracks.ampedRhodes,
            parameterId: `${tracks.rhodesGrinderDeviceId}:gain`,
            parameterName: 'Rhodes Amp Drive',
            minValue: 0,
            maxValue: 10,
            points: [
                [SECTION.rainIntro, 2.8],
                [SECTION.pocketA, 3.4],
                [SECTION.lanternHook, 4.4],
                [SECTION.tapeBreak, 2.6],
                [SECTION.finalPocket, 4.8],
                [SECTION.fadeOutro, 2.9],
                [SECTION.end, 2.2],
            ],
        }),
        automation({
            track: tracks.feltPiano,
            parameterId: `${tracks.feltPianoDeviceId}:masterGain`,
            parameterName: 'Felt Piano Dynamics',
            minValue: 0,
            maxValue: 1,
            points: [
                [SECTION.pocketA, 0.44],
                [SECTION.lanternHook, 0.56],
                [SECTION.tapeBreak, 0.62],
                [SECTION.finalPocket, 0.58],
                [SECTION.fadeOutro, 0.48],
                [SECTION.end, 0.3],
            ],
        }),
    ];
}

function spaceAutomation(tracks: AmberCrumbTracks): AutomationLane[] {
    return [
        automation({
            track: tracks.dustBus,
            parameterId: `${tracks.dustBacteriaDeviceId}:band1_lofiAmount`,
            parameterName: 'Dust Bus Grit',
            minValue: 0,
            maxValue: 100,
            points: [
                [SECTION.rainIntro, 32],
                [SECTION.pocketA, 38],
                [SECTION.lanternHook, 46],
                [SECTION.tapeBreak, 58],
                [SECTION.finalPocket, 44],
                [SECTION.fadeOutro, 34],
                [SECTION.end, 24],
            ],
        }),
        automation({
            track: tracks.tapeDelayBus,
            parameterId: `${tracks.tapeDelayDeviceId}:feedback`,
            parameterName: 'Tape Echo Feedback',
            minValue: 0,
            maxValue: 0.85,
            points: [
                [SECTION.rainIntro, 0.38],
                [SECTION.lanternHook, 0.48],
                [SECTION.tapeBreak, 0.58],
                [SECTION.finalPocket, 0.46],
                [SECTION.fadeOutro, 0.62],
                [SECTION.end, 0.35],
            ],
        }),
    ];
}

function masterAutomation(tracks: AmberCrumbTracks, masterWidthDeviceId: string): AutomationLane {
    return automation({
        track: tracks.masterTrack,
        parameterId: `${masterWidthDeviceId}:width-amount`,
        parameterName: 'Amber Width',
        minValue: 0,
        maxValue: 2,
        points: [
            [SECTION.rainIntro, 0.82],
            [SECTION.pocketA, 0.92],
            [SECTION.lanternHook, 1.08],
            [SECTION.tapeBreak, 0.86],
            [SECTION.finalPocket, 1.12],
            [SECTION.fadeOutro, 0.84],
            [SECTION.end, 0.72],
        ],
    });
}

export function restoreAmberCrumbAutomation(tracks: AmberCrumbTracks, masterWidthDeviceId: string): void {
    restoreAutomationSnapshot({
        lanes: [
            ...busLevelAutomation(tracks),
            ...performanceAutomation(tracks),
            ...spaceAutomation(tracks),
            masterAutomation(tracks, masterWidthDeviceId),
        ],
    });
}
