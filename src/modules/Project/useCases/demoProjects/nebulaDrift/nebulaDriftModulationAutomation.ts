import { mkLane } from './nebulaDriftAutomationHelpers';
import { S, TB } from './nebulaDriftConstants';

import type { NebulaDriftTracks } from './createNebulaDriftTracks';
import type { NebulaLane } from './nebulaDriftAutomationHelpers';

function createNebulaDriftMasterModulationLanes(nebula: NebulaDriftTracks): NebulaLane[] {
    const { masterTrack, tGrainHaze } = nebula;
    return [
        Object.assign(mkLane(masterTrack.id, 'width-amount', 'Master width', [1, 1.52]), {
            points: [
                { beat: 0, value: 1.04, curve: 'linear', tension: 0 },
                { beat: S.build1, value: 1.12, curve: 'smooth', tension: 0.32 },
                { beat: S.peak - 8, value: 1.28, curve: 'smooth', tension: 0.35 },
                { beat: S.peak, value: 1.14, curve: 'linear', tension: 0 },
                { beat: S.breakdown, value: 1.02, curve: 'smooth', tension: 0.3 },
                { beat: S.final, value: 1.18, curve: 'smooth', tension: 0.32 },
                { beat: TB, value: 1.08, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tGrainHaze.id, 'lfoRate', 'Grain LFO rate', [0, 24]), {
            points: [
                { beat: 8, value: 0.35, curve: 'linear', tension: 0 },
                { beat: 56, value: 11, curve: 'stairs', tension: 0, stairSteps: 5 },
                { beat: 112, value: 3.2, curve: 'step', tension: 0 },
                { beat: S.build1, value: 14, curve: 'exponential', tension: 0.42 },
                { beat: S.peak - 16, value: 6, curve: 'step', tension: 0 },
                { beat: S.peak, value: 17, curve: 'smooth', tension: 0.45 },
                { beat: S.breakdown, value: 1.2, curve: 'linear', tension: 0 },
                { beat: 288, value: 10, curve: 'stairs', tension: 0, stairSteps: 4 },
                { beat: TB, value: 4, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tGrainHaze.id, 'lfoPitchAmount', 'Grain LFO→pitch', [-1, 1]), {
            points: [
                { beat: 0, value: -0.08, curve: 'linear', tension: 0 },
                { beat: 88, value: 0.62, curve: 'smooth', tension: 0.4 },
                { beat: 160, value: -0.55, curve: 'step', tension: 0 },
                { beat: S.peak, value: 0.78, curve: 'exponential', tension: 0.35 },
                { beat: S.breakdown, value: -0.42, curve: 'linear', tension: 0 },
                { beat: TB, value: 0.22, curve: 'smooth', tension: 0.3 },
            ],
        }),
        Object.assign(mkLane(tGrainHaze.id, 'grainSize', 'Grain size ms', [5, 500]), {
            points: [
                { beat: 24, value: 95, curve: 'linear', tension: 0 },
                { beat: 140, value: 28, curve: 'exponential', tension: 0.3 },
                { beat: S.peak, value: 220, curve: 'smooth', tension: 0.38 },
                { beat: S.breakdown, value: 45, curve: 'step', tension: 0 },
                { beat: TB, value: 160, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tGrainHaze.id, 'trem-rate', 'Heli chop Hz', [0.1, 20]), {
            points: [
                { beat: 0, value: 4.2, curve: 'linear', tension: 0 },
                { beat: 72, value: 11, curve: 'stairs', tension: 0, stairSteps: 6 },
                { beat: S.build1, value: 3.5, curve: 'step', tension: 0 },
                { beat: S.peak, value: 17, curve: 'exponential', tension: 0.4 },
                { beat: S.breakdown, value: 6, curve: 'linear', tension: 0 },
                { beat: TB, value: 8.5, curve: 'smooth', tension: 0.32 },
            ],
        }),
        Object.assign(mkLane(tGrainHaze.id, 'trem-depth', 'Heli depth', [0, 1]), {
            points: [
                { beat: 40, value: 0.28, curve: 'linear', tension: 0 },
                { beat: S.peak - 24, value: 0.78, curve: 'smooth', tension: 0.35 },
                { beat: S.peak, value: 0.35, curve: 'step', tension: 0 },
                { beat: S.breakdown, value: 0.22, curve: 'linear', tension: 0 },
                { beat: TB, value: 0.38, curve: 'linear', tension: 0 },
            ],
        }),
    ];
}

function createNebulaDriftGrainAndWildLanes(nebula: NebulaDriftTracks): NebulaLane[] {
    const { tGrainHaze, tWildDrift } = nebula;
    return [
        Object.assign(mkLane(tGrainHaze.id, 'chorus-rate', 'Grain chorus rate', [0.1, 10]), {
            points: [
                { beat: S.intro, value: 0.35, curve: 'linear', tension: 0 },
                { beat: S.build1, value: 6.5, curve: 'exponential', tension: 0.36 },
                { beat: S.breakdown, value: 1.1, curve: 'step', tension: 0 },
                { beat: TB, value: 3.8, curve: 'smooth', tension: 0.3 },
            ],
        }),
        Object.assign(mkLane(tGrainHaze.id, 'autopan-rate', 'Grain orbit rate', [0.05, 10]), {
            points: [
                { beat: 0, value: 0.07, curve: 'linear', tension: 0 },
                { beat: 128, value: 2.4, curve: 'smooth', tension: 0.4 },
                { beat: S.peak, value: 0.12, curve: 'step', tension: 0 },
                { beat: 320, value: 5.5, curve: 'stairs', tension: 0, stairSteps: 5 },
                { beat: TB, value: 0.2, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tWildDrift.id, 'chaosAmount', 'Chaos intensity', [0, 1]), {
            points: [
                { beat: 16, value: 0.32, curve: 'linear', tension: 0 },
                { beat: S.build1, value: 0.62, curve: 'smooth', tension: 0.38 },
                { beat: S.peak, value: 0.82, curve: 'exponential', tension: 0.32 },
                { beat: S.breakdown, value: 0.28, curve: 'step', tension: 0 },
                { beat: S.final, value: 0.68, curve: 'smooth', tension: 0.32 },
                { beat: TB, value: 0.48, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tWildDrift.id, 'lfoRate', 'Wild LFO', [0, 22]), {
            points: [
                { beat: 0, value: 0.8, curve: 'linear', tension: 0 },
                { beat: 90, value: 12, curve: 'stairs', tension: 0, stairSteps: 4 },
                { beat: S.peak, value: 3.5, curve: 'step', tension: 0 },
                { beat: S.breakdown, value: 15, curve: 'smooth', tension: 0.42 },
                { beat: TB, value: 6, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tWildDrift.id, 'rev-decay', 'Chaos space decay', [0.1, 18]), {
            points: [
                { beat: 48, value: 3.2, curve: 'linear', tension: 0 },
                { beat: S.peak, value: 11, curve: 'exponential', tension: 0.3 },
                { beat: S.breakdown, value: 2.4, curve: 'step', tension: 0 },
                { beat: S.final, value: 14, curve: 'smooth', tension: 0.35 },
                { beat: TB, value: 5.5, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tWildDrift.id, 'delay-time', 'Chaos delay ms', [1, 2000]), {
            points: [
                { beat: S.build1, value: 280, curve: 'linear', tension: 0 },
                { beat: S.peak - 8, value: 920, curve: 'exponential', tension: 0.38 },
                { beat: S.peak, value: 180, curve: 'step', tension: 0 },
                { beat: S.breakdown, value: 1100, curve: 'smooth', tension: 0.32 },
                { beat: TB, value: 420, curve: 'linear', tension: 0 },
            ],
        }),
    ];
}

export function createNebulaDriftModulationLanes(nebula: NebulaDriftTracks): NebulaLane[] {
    return [...createNebulaDriftMasterModulationLanes(nebula), ...createNebulaDriftGrainAndWildLanes(nebula)];
}
