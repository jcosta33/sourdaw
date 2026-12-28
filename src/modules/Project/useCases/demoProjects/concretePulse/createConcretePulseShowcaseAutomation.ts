import { createAutomationLane } from '#/modules/Automation/useCases';

import { FINAL_TWO_BARS_START, SECTION, TOTAL_BEATS } from './concretePulseConstants';

import type { Track } from '#/modules/Arrangement/stores';
import type { ConcretePulseShowcaseTracks } from './createConcretePulseShowcase';

type AutomationLane = ReturnType<typeof createAutomationLane>;
type AutomationPoint = AutomationLane['points'][number];
type Curve = AutomationPoint['curve'];

type AutomationInput = {
    track: Track;
    parameterId: string;
    parameterName: string;
    minValue: number;
    maxValue: number;
    points: AutomationPoint[];
};

function automation(input: AutomationInput): AutomationLane {
    return Object.assign(
        createAutomationLane(input.track.id, input.parameterId, input.parameterName, input.minValue, input.maxValue),
        { points: input.points }
    );
}

function point(beat: number, value: number, curve: Curve = 'linear'): AutomationPoint {
    return { beat, value, curve, tension: curve === 'linear' || curve === 'step' ? 0 : 0.3 };
}

function padAutomation(tracks: ConcretePulseShowcaseTracks): AutomationLane[] {
    return tracks.toasterPads.map((pad, index) =>
        automation({
            track: pad,
            parameterId: 'gain',
            parameterName: `${pad.name} Level`,
            minValue: 0,
            maxValue: 1,
            points: [
                point(0, 0.42 + (index % 4) * 0.04),
                point(SECTION.groove, 0.52 + (index % 3) * 0.04, 'smooth'),
                point(SECTION.breakdown, 0.2 + (index % 3) * 0.04, 'step'),
                point(SECTION.final, 0.58 + (index % 4) * 0.05, 'smooth'),
                point(SECTION.redline, 0.66 + (index % 4) * 0.05, 'exponential'),
                point(SECTION.outro, 0.44 + (index % 3) * 0.04),
                point(TOTAL_BEATS, 0.24),
            ],
        })
    );
}

function subHarmonicsAutomation(tracks: ConcretePulseShowcaseTracks): AutomationLane[] {
    return [
        automation({
            track: tracks.subHarmonics,
            parameterId: 'gain',
            parameterName: 'Sub Harmonics Level',
            minValue: 0,
            maxValue: 1,
            points: [
                point(0, 0),
                point(64, 0.48, 'smooth'),
                point(SECTION.breakdown, 0, 'step'),
                point(SECTION.final, 0.68, 'smooth'),
                point(SECTION.redline, 0.76),
                point(SECTION.outro, 0.48),
                point(FINAL_TWO_BARS_START, 0),
                point(TOTAL_BEATS, 0),
            ],
        }),
        automation({
            track: tracks.subHarmonics,
            parameterId: 'filterCutoff',
            parameterName: 'Reese Filter',
            minValue: 120,
            maxValue: 10000,
            points: [
                point(64, 500),
                point(SECTION.breakdown, 1600, 'exponential'),
                point(SECTION.final, 900, 'step'),
                point(SECTION.redline, 2400, 'exponential'),
                point(TOTAL_BEATS, 400),
            ],
        }),
    ];
}

function melodicAutomation(tracks: ConcretePulseShowcaseTracks): AutomationLane[] {
    return [
        automation({
            track: tracks.glassBells,
            parameterId: 'gain',
            parameterName: 'Glass Bells Level',
            minValue: 0,
            maxValue: 1,
            points: [
                point(0, 0.18),
                point(SECTION.lift, 0.38, 'smooth'),
                point(SECTION.breakdown, 0.55),
                point(SECTION.final, 0.32),
                point(SECTION.redline, 0.48, 'smooth'),
                point(TOTAL_BEATS, 0.16),
            ],
        }),
        automation({
            track: tracks.naanSitar,
            parameterId: 'gain',
            parameterName: 'Sitar Level',
            minValue: 0,
            maxValue: 1,
            points: [
                point(0, 0),
                point(124, 0),
                point(SECTION.breakdown, 0.52, 'smooth'),
                point(SECTION.ignition, 0.2),
                point(240, 0.55, 'smooth'),
                point(SECTION.redline, 0.62),
                point(SECTION.outro, 0.28),
                point(TOTAL_BEATS, 0),
            ],
        }),
        automation({
            track: tracks.pullmanOrgan,
            parameterId: 'gain',
            parameterName: 'Pullman Organ Level',
            minValue: 0,
            maxValue: 1,
            points: [
                point(0, 0),
                point(64, 0.28, 'smooth'),
                point(SECTION.breakdown, 0.42),
                point(SECTION.final, 0.32),
                point(SECTION.redline, 0.45, 'smooth'),
                point(TOTAL_BEATS, 0.12),
            ],
        }),
    ];
}

function textureAutomation(tracks: ConcretePulseShowcaseTracks): AutomationLane[] {
    return [
        automation({
            track: tracks.levainStrings,
            parameterId: 'gain',
            parameterName: 'Levain Strings Level',
            minValue: 0,
            maxValue: 1,
            points: [
                point(0, 0),
                point(SECTION.groove, 0.18, 'smooth'),
                point(SECTION.breakdown, 0.5, 'smooth'),
                point(SECTION.final, 0.32),
                point(SECTION.redline, 0.48, 'smooth'),
                point(SECTION.outro, 0.35),
                point(TOTAL_BEATS, 0),
            ],
        }),
        automation({
            track: tracks.levainStrings,
            parameterId: 'pan',
            parameterName: 'Strings Pan',
            minValue: -1,
            maxValue: 1,
            points: [
                point(0, -0.2),
                point(SECTION.breakdown, 0.65, 's-curve'),
                point(SECTION.final, -0.35, 's-curve'),
                point(SECTION.outro, 0.55, 'smooth'),
                point(TOTAL_BEATS, -0.2),
            ],
        }),
        automation({
            track: tracks.grandBoulePiano,
            parameterId: 'masterGain',
            parameterName: 'Grand Boule Level',
            minValue: 0,
            maxValue: 1,
            points: [
                point(0, 0),
                point(SECTION.lift, 0.45, 'smooth'),
                point(SECTION.breakdown, 0.15, 'step'),
                point(SECTION.final, 0.5, 'smooth'),
                point(SECTION.redline, 0.65),
                point(TOTAL_BEATS, 0),
            ],
        }),
    ];
}

function instrumentAutomation(tracks: ConcretePulseShowcaseTracks): AutomationLane[] {
    return [...subHarmonicsAutomation(tracks), ...melodicAutomation(tracks), ...textureAutomation(tracks)];
}

export function createConcretePulseShowcaseAutomation(tracks: ConcretePulseShowcaseTracks): AutomationLane[] {
    return [
        ...padAutomation(tracks),
        ...instrumentAutomation(tracks),
        automation({
            track: tracks.proofBus,
            parameterId: 'decay',
            parameterName: 'Proof Chamber Decay',
            minValue: 0.1,
            maxValue: 1,
            points: [
                point(0, 0.58),
                point(SECTION.breakdown, 0.9, 'exponential'),
                point(SECTION.final, 0.68, 'step'),
                point(SECTION.redline, 0.76),
                point(TOTAL_BEATS, 0.52),
            ],
        }),
    ];
}
