import { mkLane } from './nebulaDriftAutomationHelpers';
import { S, TB } from './nebulaDriftConstants';

import type { NebulaDriftTracks } from './createNebulaDriftTracks';
import type { NebulaLane } from './nebulaDriftAutomationHelpers';

function createNebulaDriftSweepLanes(nebula: NebulaDriftTracks): NebulaLane[] {
    const { tSweepHorizon, tWarmHalo } = nebula;
    return [
        Object.assign(mkLane(tSweepHorizon.id, 'lfoRate', 'Sweep LFO Hz', [0, 22]), {
            points: [
                { beat: 20, value: 0.25, curve: 'linear', tension: 0 },
                { beat: 100, value: 9, curve: 'stairs', tension: 0, stairSteps: 5 },
                { beat: S.peak, value: 0.6, curve: 'step', tension: 0 },
                { beat: S.breakdown, value: 14, curve: 'exponential', tension: 0.4 },
                { beat: TB, value: 4, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tSweepHorizon.id, 'lfoPitchAmount', 'Sweep LFO→pitch', [-1, 1]), {
            points: [
                { beat: 0, value: 0.02, curve: 'linear', tension: 0 },
                { beat: S.build1, value: 0.55, curve: 'smooth', tension: 0.35 },
                { beat: S.peak, value: -0.48, curve: 'step', tension: 0 },
                { beat: TB, value: 0.28, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tSweepHorizon.id, 'phaser-rate', 'Sweep phaser Hz', [0.1, 10]), {
            points: [
                { beat: 32, value: 0.12, curve: 'linear', tension: 0 },
                { beat: S.peak, value: 7.2, curve: 'exponential', tension: 0.36 },
                { beat: S.breakdown, value: 0.35, curve: 'step', tension: 0 },
                { beat: 340, value: 5.5, curve: 'stairs', tension: 0, stairSteps: 6 },
                { beat: TB, value: 1.4, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tSweepHorizon.id, 'phaser-feedback', 'Sweep phaser FB', [0, 0.95]), {
            points: [
                { beat: 60, value: 0.42, curve: 'linear', tension: 0 },
                { beat: S.peak, value: 0.82, curve: 'smooth', tension: 0.3 },
                { beat: S.breakdown, value: 0.28, curve: 'step', tension: 0 },
                { beat: TB, value: 0.62, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tWarmHalo.id, 'delay-time', 'Halo echo ms', [1, 2000]), {
            points: [
                { beat: S.intro, value: 380, curve: 'linear', tension: 0 },
                { beat: S.build1, value: 720, curve: 'smooth', tension: 0.32 },
                { beat: S.peak, value: 140, curve: 'step', tension: 0 },
                { beat: S.breakdown, value: 980, curve: 'exponential', tension: 0.34 },
                { beat: S.final, value: 260, curve: 'stairs', tension: 0, stairSteps: 5 },
                { beat: TB, value: 520, curve: 'linear', tension: 0 },
            ],
        }),
    ];
}

function createNebulaDriftRiseAndMistLanes(nebula: NebulaDriftTracks): NebulaLane[] {
    const { tDarkMist, tRisingMist } = nebula;
    return [
        Object.assign(mkLane(tRisingMist.id, 'msegToFilter', 'Rise MSEG→F', [-1, 1]), {
            points: [
                { beat: 0, value: 0.45, curve: 'linear', tension: 0 },
                { beat: S.build1, value: -0.72, curve: 'smooth', tension: 0.38 },
                { beat: S.peak, value: 0.88, curve: 'exponential', tension: 0.35 },
                { beat: S.breakdown, value: -0.35, curve: 'step', tension: 0 },
                { beat: TB, value: 0.62, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tRisingMist.id, 'lfoRate', 'Rise LFO', [0, 18]), {
            points: [
                { beat: 40, value: 0.15, curve: 'linear', tension: 0 },
                { beat: 160, value: 11, curve: 'stairs', tension: 0, stairSteps: 5 },
                { beat: S.breakdown, value: 0.4, curve: 'step', tension: 0 },
                { beat: TB, value: 7, curve: 'smooth', tension: 0.33 },
            ],
        }),
        Object.assign(mkLane(tRisingMist.id, 'trem-rate', 'Rise chop Hz', [0.1, 20]), {
            points: [
                { beat: 0, value: 2.8, curve: 'linear', tension: 0 },
                { beat: S.peak - 20, value: 14, curve: 'exponential', tension: 0.4 },
                { beat: S.peak, value: 3.2, curve: 'step', tension: 0 },
                { beat: TB, value: 6, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tRisingMist.id, 'phaser-rate', 'Rise bloom Hz', [0.1, 10]), {
            points: [
                { beat: 72, value: 0.08, curve: 'linear', tension: 0 },
                { beat: S.peak, value: 5.5, curve: 'smooth', tension: 0.36 },
                { beat: S.breakdown, value: 0.15, curve: 'step', tension: 0 },
                { beat: TB, value: 2.8, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tDarkMist.id, 'lfoRate', 'Mist LFO', [0, 12]), {
            points: [
                { beat: 0, value: 0.06, curve: 'linear', tension: 0 },
                { beat: S.build1, value: 4.5, curve: 'smooth', tension: 0.35 },
                { beat: S.peak, value: 0.9, curve: 'step', tension: 0 },
                { beat: S.breakdown, value: 7.5, curve: 'exponential', tension: 0.38 },
                { beat: TB, value: 2.2, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tDarkMist.id, 'lfoFilterAmount', 'Mist LFO→F', [-1, 1]), {
            points: [
                { beat: 28, value: 0.18, curve: 'linear', tension: 0 },
                { beat: S.peak, value: 0.72, curve: 'stairs', tension: 0, stairSteps: 4 },
                { beat: S.breakdown, value: 0.12, curve: 'step', tension: 0 },
                { beat: TB, value: 0.55, curve: 'linear', tension: 0 },
            ],
        }),
    ];
}

function createNebulaDriftVeilLanes(nebula: NebulaDriftTracks): NebulaLane[] {
    const { tDarkMist, tEtherealVeil } = nebula;
    return [
        Object.assign(mkLane(tDarkMist.id, 'trem-rate', 'Mist chop Hz', [0.1, 20]), {
            points: [
                { beat: 96, value: 1.8, curve: 'linear', tension: 0 },
                { beat: S.peak, value: 9, curve: 'exponential', tension: 0.35 },
                { beat: S.breakdown, value: 2.2, curve: 'step', tension: 0 },
                { beat: TB, value: 4.5, curve: 'smooth', tension: 0.3 },
            ],
        }),
        Object.assign(mkLane(tEtherealVeil.id, 'lfoRate', 'Veil LFO', [0, 10]), {
            points: [
                { beat: 0, value: 0.18, curve: 'linear', tension: 0 },
                { beat: S.build1, value: 5.5, curve: 'stairs', tension: 0, stairSteps: 5 },
                { beat: S.breakdown, value: 0.25, curve: 'step', tension: 0 },
                { beat: TB, value: 3.2, curve: 'smooth', tension: 0.32 },
            ],
        }),
        Object.assign(mkLane(tEtherealVeil.id, 'lfoFilterAmount', 'Veil LFO→F', [-1, 1]), {
            points: [
                { beat: 48, value: 0.12, curve: 'linear', tension: 0 },
                { beat: S.peak, value: 0.68, curve: 'exponential', tension: 0.3 },
                { beat: S.breakdown, value: -0.42, curve: 'linear', tension: 0 },
                { beat: TB, value: 0.22, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tEtherealVeil.id, 'rev-decay', 'Veil decay s', [0.1, 20]), {
            points: [
                { beat: 24, value: 4.5, curve: 'linear', tension: 0 },
                { beat: S.peak, value: 9.5, curve: 'smooth', tension: 0.28 },
                { beat: S.breakdown, value: 2.8, curve: 'step', tension: 0 },
                { beat: TB, value: 6.2, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tEtherealVeil.id, 'trem-rate', 'Veil chop Hz', [0.1, 20]), {
            points: [
                { beat: 80, value: 2.4, curve: 'linear', tension: 0 },
                { beat: S.peak, value: 11, curve: 'exponential', tension: 0.38 },
                { beat: S.breakdown, value: 3.5, curve: 'step', tension: 0 },
                { beat: TB, value: 5, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tEtherealVeil.id, 'trem-depth', 'Veil chop depth', [0, 1]), {
            points: [
                { beat: 0, value: 0.22, curve: 'linear', tension: 0 },
                { beat: S.peak - 32, value: 0.72, curve: 'smooth', tension: 0.3 },
                { beat: S.breakdown, value: 0.28, curve: 'step', tension: 0 },
                { beat: TB, value: 0.48, curve: 'linear', tension: 0 },
            ],
        }),
    ];
}

export function createNebulaDriftMotionLanes(nebula: NebulaDriftTracks): NebulaLane[] {
    return [
        ...createNebulaDriftSweepLanes(nebula),
        ...createNebulaDriftRiseAndMistLanes(nebula),
        ...createNebulaDriftVeilLanes(nebula),
    ];
}
