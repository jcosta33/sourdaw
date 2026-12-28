import { mkLane } from './nebulaDriftAutomationHelpers';
import { S, TB } from './nebulaDriftConstants';

import type { NebulaDriftTracks } from './createNebulaDriftTracks';
import type { NebulaLane } from './nebulaDriftAutomationHelpers';

function createNebulaDriftPanPositionLanes(nebula: NebulaDriftTracks): NebulaLane[] {
    const { tDarkMist, tEtherealVeil, tGrainHaze, tWarmHalo, tWildDrift } = nebula;
    return [
        Object.assign(mkLane(tDarkMist.id, 'pan', 'Mist pan', [0, 1]), {
            points: [
                { beat: 0, value: 0.42, curve: 'linear', tension: 0 },
                { beat: 96, value: 0.78, curve: 's-curve', tension: 0.55 },
                { beat: 200, value: 0.22, curve: 's-curve', tension: 0.5 },
                { beat: TB, value: 0.6, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tGrainHaze.id, 'pan', 'Grain pan', [0, 1]), {
            points: [
                { beat: 0, value: 0.3, curve: 'linear', tension: 0 },
                { beat: 120, value: 0.85, curve: 'smooth', tension: 0.45 },
                { beat: 240, value: 0.18, curve: 'smooth', tension: 0.5 },
                { beat: TB, value: 0.72, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tEtherealVeil.id, 'pan', 'Veil pan', [0, 1]), {
            points: [
                { beat: 16, value: 0.65, curve: 'linear', tension: 0 },
                { beat: 160, value: 0.25, curve: 's-curve', tension: 0.4 },
                { beat: 300, value: 0.88, curve: 's-curve', tension: 0.42 },
                { beat: TB, value: 0.48, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tWildDrift.id, 'filterCutoff', 'Wild cutoff', [250, 12000]), {
            points: [
                { beat: 0, value: 900, curve: 'linear', tension: 0 },
                { beat: 100, value: 7200, curve: 'exponential', tension: 0.35 },
                { beat: S.peak, value: 10000, curve: 'linear', tension: 0 },
                { beat: S.breakdown, value: 1800, curve: 'exponential', tension: 0.4 },
                { beat: S.final, value: 6500, curve: 'smooth', tension: 0.38 },
                { beat: TB, value: 700, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tWildDrift.id, 'delay-mix', 'Chaos delay', [0, 1]), {
            points: [
                { beat: 40, value: 0.15, curve: 'linear', tension: 0 },
                { beat: S.peak, value: 0.55, curve: 'exponential', tension: 0.3 },
                { beat: S.breakdown, value: 0.72, curve: 'linear', tension: 0 },
                { beat: TB, value: 0.2, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tWarmHalo.id, 'reverbMix', 'Halo verb', [0, 1]), {
            points: [
                { beat: 20, value: 0.32, curve: 'linear', tension: 0 },
                { beat: S.build1, value: 0.58, curve: 'smooth', tension: 0.35 },
                { beat: S.peak, value: 0.82, curve: 'linear', tension: 0 },
                { beat: S.breakdown, value: 0.4, curve: 'smooth', tension: 0.4 },
                { beat: TB, value: 0.68, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tWarmHalo.id, 'delay-feedback', 'Halo FB', [0, 0.92]), {
            points: [
                { beat: 48, value: 0.22, curve: 'linear', tension: 0 },
                { beat: 180, value: 0.68, curve: 'exponential', tension: 0.25 },
                { beat: S.breakdown, value: 0.35, curve: 'linear', tension: 0 },
                { beat: TB, value: 0.58, curve: 'smooth', tension: 0.35 },
            ],
        }),
    ];
}

function createNebulaDriftFilterToneLanes(nebula: NebulaDriftTracks): NebulaLane[] {
    const { tDarkMist, tGrainStutter, tPluckA, tSweepHorizon } = nebula;
    return [
        Object.assign(mkLane(tSweepHorizon.id, 'lfoFilterAmount', 'Sweep LFO→F', [-1, 1]), {
            points: [
                { beat: 0, value: 0.2, curve: 'linear', tension: 0 },
                { beat: 140, value: 0.75, curve: 's-curve', tension: 0.48 },
                { beat: S.breakdown, value: 0.15, curve: 'linear', tension: 0 },
                { beat: TB, value: 0.82, curve: 'exponential', tension: 0.28 },
            ],
        }),
        Object.assign(mkLane(tSweepHorizon.id, 'pan', 'Sweep pan', [0, 1]), {
            points: [
                { beat: 0, value: 0.14, curve: 'linear', tension: 0 },
                { beat: S.build1, value: 0.78, curve: 'smooth', tension: 0.4 },
                { beat: S.peak, value: 0.22, curve: 'smooth', tension: 0.38 },
                { beat: S.breakdown, value: 0.58, curve: 'smooth', tension: 0.36 },
                { beat: S.final, value: 0.26, curve: 'smooth', tension: 0.35 },
                { beat: TB, value: 0.62, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tDarkMist.id, 'filter-cutoff', 'Mist EQ', [200, 12000]), {
            points: [
                { beat: 0, value: 1800, curve: 'linear', tension: 0 },
                { beat: S.peak, value: 6200, curve: 'exponential', tension: 0.3 },
                { beat: S.breakdown, value: 900, curve: 'exponential', tension: 0.35 },
                { beat: TB, value: 4800, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tGrainStutter.id, 'grainDensity', 'Stutter density', [1, 100]), {
            points: [
                { beat: 24, value: 35, curve: 'linear', tension: 0 },
                { beat: S.peak, value: 88, curve: 'exponential', tension: 0.32 },
                { beat: S.breakdown, value: 42, curve: 'smooth', tension: 0.4 },
                { beat: TB, value: 72, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tGrainStutter.id, 'crush-mix', 'Crush wet', [0, 1]), {
            points: [
                { beat: 60, value: 0.12, curve: 'linear', tension: 0 },
                { beat: 200, value: 0.42, curve: 'exponential', tension: 0.35 },
                { beat: TB, value: 0.18, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tGrainStutter.id, 'autopan-rate', 'Stutter pan rate', [0.1, 10]), {
            points: [
                { beat: 0, value: 0.35, curve: 'linear', tension: 0 },
                { beat: S.peak, value: 4.2, curve: 'smooth', tension: 0.4 },
                { beat: TB, value: 0.9, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tPluckA.id, 'delay-mix', 'Pluck delay', [0, 1]), {
            points: [
                { beat: S.build1, value: 0.22, curve: 'linear', tension: 0 },
                { beat: S.peak, value: 0.48, curve: 'exponential', tension: 0.28 },
                { beat: S.breakdown, value: 0.62, curve: 'linear', tension: 0 },
                { beat: TB, value: 0.28, curve: 'linear', tension: 0 },
            ],
        }),
    ];
}

function createNebulaDriftTextureToneLanes(nebula: NebulaDriftTracks): NebulaLane[] {
    const { tBellDust, tSeqRipple } = nebula;
    return [
        Object.assign(mkLane(tBellDust.id, 'phaser-rate', 'Bell phase rate', [0.1, 10]), {
            points: [
                { beat: 0, value: 0.15, curve: 'linear', tension: 0 },
                { beat: 160, value: 3.8, curve: 'exponential', tension: 0.38 },
                { beat: TB, value: 0.45, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tSeqRipple.id, 'filter-cutoff', 'Growl cutoff', [100, 12000]), {
            points: [
                { beat: 32, value: 3200, curve: 'linear', tension: 0 },
                { beat: S.peak, value: 9800, curve: 'exponential', tension: 0.3 },
                { beat: S.breakdown, value: 1400, curve: 'exponential', tension: 0.35 },
                { beat: TB, value: 7200, curve: 'smooth', tension: 0.36 },
            ],
        }),
        Object.assign(mkLane(tSeqRipple.id, 'pan', 'Growl pan', [0, 1]), {
            points: [
                { beat: 0, value: 0.72, curve: 'linear', tension: 0 },
                { beat: 220, value: 0.28, curve: 's-curve', tension: 0.5 },
                { beat: TB, value: 0.68, curve: 'linear', tension: 0 },
            ],
        }),
    ];
}

export function createNebulaDriftPanLanes(nebula: NebulaDriftTracks): NebulaLane[] {
    return [
        ...createNebulaDriftPanPositionLanes(nebula),
        ...createNebulaDriftFilterToneLanes(nebula),
        ...createNebulaDriftTextureToneLanes(nebula),
    ];
}
