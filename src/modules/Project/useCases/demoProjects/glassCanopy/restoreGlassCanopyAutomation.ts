import { createAutomationLane, restoreAutomationSnapshot } from '#/modules/Automation/useCases';

import { SECTION } from './glassCanopyConstants';

import type { Track } from '#/modules/Arrangement/stores';
import type { GlassCanopyTracks } from './createGlassCanopyTracks';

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

function sectionLevelAutomation(tracks: GlassCanopyTracks): AutomationLane[] {
    return [
        levelAutomation(tracks.stringsBus, 'String Ensemble Level', [
            [SECTION.firstLight, 0.45],
            [SECTION.wovenBranches, 0.65],
            [SECTION.openSky, 0.75],
            [SECTION.sunlitCanopy, 0.9],
            [SECTION.fullOrchestra, 1],
            [SECTION.afterglow, 0.65],
            [SECTION.end, 0.35],
        ]),
        levelAutomation(tracks.windsBus, 'Woodwind Level', [
            [SECTION.firstLight, 0.3],
            [SECTION.wovenBranches, 0.58],
            [SECTION.openSky, 0.68],
            [SECTION.sunlitCanopy, 0.74],
            [SECTION.afterglow, 0.42],
            [SECTION.end, 0.28],
        ]),
        levelAutomation(tracks.brassBus, 'Brass Level', [
            [SECTION.firstLight, 0.2],
            [SECTION.openSky, 0.5],
            [SECTION.sunlitCanopy, 0.72],
            [SECTION.fullOrchestra, 0.82],
            [SECTION.afterglow, 0.2],
        ]),
    ];
}

function featuredStringsAutomation(tracks: GlassCanopyTracks): AutomationLane[] {
    const theme = tracks.levainParts[0]?.track;
    const highCanopy = tracks.levainParts[2]?.track;
    if (theme === undefined || highCanopy === undefined) {
        throw new Error('Glass Canopy is missing a required string automation target');
    }
    return [
        automation({
            track: theme,
            parameterId: 'masterGain',
            parameterName: 'Featured Strings Dynamics',
            minValue: 0,
            maxValue: 2,
            points: [
                [SECTION.firstLight, 0.58],
                [SECTION.wovenBranches, 0.68],
                [SECTION.openSky, 0.78],
                [SECTION.sunlitCanopy, 0.92],
                [SECTION.fullOrchestra, 1],
                [SECTION.afterglow, 0.62],
                [SECTION.end, 0.42],
            ],
        }),
        automation({
            track: highCanopy,
            parameterId: 'pan',
            parameterName: 'High Canopy Movement',
            minValue: -1,
            maxValue: 1,
            points: [
                [SECTION.firstLight, -0.3],
                [SECTION.openSky, 0.18],
                [SECTION.sunlitCanopy, -0.12],
                [SECTION.afterglow, 0.24],
                [SECTION.end, -0.3],
            ],
        }),
    ];
}

function keyboardAutomation(tracks: GlassCanopyTracks): AutomationLane {
    return automation({
        track: tracks.colorParts.piano,
        parameterId: 'masterGain',
        parameterName: 'Piano Dynamics',
        minValue: 0,
        maxValue: 1,
        points: [
            [SECTION.firstLight, 0.5],
            [SECTION.openSky, 0.62],
            [SECTION.sunlitCanopy, 0.72],
            [SECTION.afterglow, 0.58],
            [SECTION.end, 0.36],
        ],
    });
}

function atmosphereAutomation(tracks: GlassCanopyTracks): AutomationLane {
    return automation({
        track: tracks.atmosphere,
        parameterId: 'filterCutoff',
        parameterName: 'Forest Air Brightness',
        minValue: 200,
        maxValue: 10_000,
        points: [
            [SECTION.firstLight, 700],
            [SECTION.openSky, 1800],
            [SECTION.sunlitCanopy, 3200],
            [SECTION.afterglow, 1200],
            [SECTION.end, 600],
        ],
    });
}

function spaceAutomation(tracks: GlassCanopyTracks): AutomationLane[] {
    return [
        automation({
            track: tracks.hallBus,
            parameterId: 'rev-decay',
            parameterName: 'Hall Decay',
            minValue: 0.1,
            maxValue: 12,
            points: [
                [SECTION.firstLight, 4.6],
                [SECTION.openSky, 5.8],
                [SECTION.sunlitCanopy, 5.2],
                [SECTION.afterglow, 6.4],
            ],
        }),
        automation({
            track: tracks.cathedralBus,
            parameterId: 'decay',
            parameterName: 'Cathedral Decay',
            minValue: 0,
            maxValue: 1,
            points: [
                [SECTION.firstLight, 0.72],
                [SECTION.openSky, 0.86],
                [SECTION.fullOrchestra, 0.8],
                [SECTION.afterglow, 0.92],
            ],
        }),
        automation({
            track: tracks.delayBus,
            parameterId: 'feedback',
            parameterName: 'Echo Feedback',
            minValue: 0,
            maxValue: 0.85,
            points: [
                [SECTION.firstLight, 0.24],
                [SECTION.openSky, 0.36],
                [SECTION.fullOrchestra, 0.3],
                [SECTION.afterglow, 0.42],
                [SECTION.end, 0.3],
            ],
        }),
    ];
}

function masterAutomation(tracks: GlassCanopyTracks, masterWidthDeviceId: string): AutomationLane {
    return automation({
        track: tracks.masterTrack,
        parameterId: `${masterWidthDeviceId}:width-amount`,
        parameterName: 'Canopy Width',
        minValue: 0,
        maxValue: 2,
        points: [
            [SECTION.firstLight, 0.85],
            [SECTION.openSky, 1.05],
            [SECTION.fullOrchestra, 1.2],
            [SECTION.afterglow, 0.95],
            [SECTION.end, 0.8],
        ],
    });
}

export function restoreGlassCanopyAutomation(tracks: GlassCanopyTracks, masterWidthDeviceId: string): void {
    restoreAutomationSnapshot({
        lanes: [
            ...sectionLevelAutomation(tracks),
            ...featuredStringsAutomation(tracks),
            keyboardAutomation(tracks),
            atmosphereAutomation(tracks),
            ...spaceAutomation(tracks),
            masterAutomation(tracks, masterWidthDeviceId),
        ],
    });
}
