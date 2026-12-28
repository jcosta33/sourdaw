import { mkLane } from './nebulaDriftAutomationHelpers';
import { S, TB } from './nebulaDriftConstants';

import type { NebulaDriftTracks } from './createNebulaDriftTracks';
import type { NebulaLane } from './nebulaDriftAutomationHelpers';

function createNebulaDriftGrowlAndTextureLanes(nebula: NebulaDriftTracks): NebulaLane[] {
    const { tBellDust, tGrainStutter, tLeadMoog, tPluckA, tSeqRipple } = nebula;
    return [
        Object.assign(mkLane(tSeqRipple.id, 'seqRate', 'Growl seq Hz', [0.5, 20]), {
            points: [
                { beat: 16, value: 5.5, curve: 'linear', tension: 0 },
                { beat: S.build1, value: 14, curve: 'stairs', tension: 0, stairSteps: 6 },
                { beat: S.peak, value: 3.2, curve: 'step', tension: 0 },
                { beat: S.peak + 8, value: 17, curve: 'step', tension: 0 },
                { beat: S.breakdown, value: 6, curve: 'smooth', tension: 0.35 },
                { beat: TB, value: 11, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tGrainStutter.id, 'audioModRate', 'Stutter AM rate', [0, 500]), {
            points: [
                { beat: 32, value: 0, curve: 'linear', tension: 0 },
                { beat: S.build1, value: 180, curve: 'smooth', tension: 0.35 },
                { beat: S.peak, value: 420, curve: 'exponential', tension: 0.32 },
                { beat: S.breakdown, value: 60, curve: 'step', tension: 0 },
                { beat: TB, value: 260, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tGrainStutter.id, 'audioModDepth', 'Stutter AM depth', [0, 1]), {
            points: [
                { beat: 48, value: 0.08, curve: 'linear', tension: 0 },
                { beat: S.peak, value: 0.62, curve: 'smooth', tension: 0.33 },
                { beat: TB, value: 0.18, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tBellDust.id, 'chorus-rate', 'Bell shimmer rate', [0.1, 10]), {
            points: [
                { beat: 0, value: 0.22, curve: 'linear', tension: 0 },
                { beat: S.peak, value: 7.8, curve: 'exponential', tension: 0.36 },
                { beat: S.breakdown, value: 0.35, curve: 'step', tension: 0 },
                { beat: TB, value: 2.2, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tPluckA.id, 'delay-time', 'Pluck dots ms', [1, 2000]), {
            points: [
                { beat: S.build1, value: 340, curve: 'linear', tension: 0 },
                { beat: S.peak, value: 780, curve: 'smooth', tension: 0.3 },
                { beat: S.breakdown, value: 120, curve: 'step', tension: 0 },
                { beat: TB, value: 520, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tLeadMoog.id, 'delay-time', 'Sitar dots ms', [1, 2000]), {
            points: [
                { beat: 56, value: 320, curve: 'linear', tension: 0 },
                { beat: S.peak - 4, value: 900, curve: 'exponential', tension: 0.34 },
                { beat: S.peak, value: 200, curve: 'step', tension: 0 },
                { beat: S.breakdown, value: 640, curve: 'smooth', tension: 0.28 },
                { beat: TB, value: 400, curve: 'linear', tension: 0 },
            ],
        }),
    ];
}

function createNebulaDriftSitarLanes(nebula: NebulaDriftTracks): NebulaLane[] {
    const { tLeadMoog, tLeadSync } = nebula;
    return [
        Object.assign(mkLane(tLeadMoog.id, 'chorus-mix', 'Sitar width wet', [0, 1]), {
            points: [
                { beat: 0, value: 0.18, curve: 'linear', tension: 0 },
                { beat: S.final, value: 0.42, curve: 'smooth', tension: 0.3 },
                { beat: TB, value: 0.24, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tLeadMoog.id, 'lfoRate', 'Sitar LFO', [0, 12]), {
            points: [
                { beat: S.build1, value: 0.05, curve: 'linear', tension: 0 },
                { beat: S.peak, value: 6.5, curve: 'stairs', tension: 0, stairSteps: 5 },
                { beat: S.breakdown, value: 0.2, curve: 'step', tension: 0 },
                { beat: TB, value: 3, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tLeadSync.id, 'rev-mix', 'Sync tail wet', [0, 1]), {
            points: [
                { beat: S.build1, value: 0.12, curve: 'linear', tension: 0 },
                { beat: S.peak, value: 0.48, curve: 'exponential', tension: 0.3 },
                { beat: S.breakdown, value: 0.62, curve: 'linear', tension: 0 },
                { beat: TB, value: 0.22, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tLeadSync.id, 'lfoFilterAmount', 'Sync LFO→F', [-1, 1]), {
            points: [
                { beat: 0, value: 0.1, curve: 'linear', tension: 0 },
                { beat: S.peak, value: 0.75, curve: 'smooth', tension: 0.35 },
                { beat: S.breakdown, value: -0.35, curve: 'step', tension: 0 },
                { beat: TB, value: 0.45, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tLeadMoog.id, 'pan', 'Sitar pan', [0, 1]), {
            points: [
                { beat: S.build1, value: 0.48, curve: 'linear', tension: 0 },
                { beat: S.peak, value: 0.52, curve: 'smooth', tension: 0.2 },
                { beat: S.breakdown, value: 0.45, curve: 'linear', tension: 0 },
                { beat: TB, value: 0.5, curve: 'linear', tension: 0 },
            ],
        }),
    ];
}

function createNebulaDriftBassAndLevainLanes(nebula: NebulaDriftTracks): NebulaLane[] {
    const { tBassGroove, tLevAnswer, tLevCall, tLevMid } = nebula;
    return [
        Object.assign(mkLane(tBassGroove.id, 'pan', 'Reese pan', [0, 1]), {
            points: [
                { beat: 100, value: 0.45, curve: 'linear', tension: 0 },
                { beat: 260, value: 0.58, curve: 'smooth', tension: 0.35 },
                { beat: TB, value: 0.48, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tLevCall.id, 'vibratoDepth', 'Call vibrato', [0, 1]), {
            points: [
                { beat: 12, value: 0.06, curve: 'linear', tension: 0 },
                { beat: 180, value: 0.38, curve: 'smooth', tension: 0.38 },
                { beat: TB, value: 0.12, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tLevAnswer.id, 'pan', 'Answer pan', [0, 1]), {
            points: [
                { beat: 0, value: 0.68, curve: 'linear', tension: 0 },
                { beat: 150, value: 0.32, curve: 's-curve', tension: 0.45 },
                { beat: 280, value: 0.82, curve: 's-curve', tension: 0.42 },
                { beat: TB, value: 0.5, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tLevMid.id, 'pan', 'Levain mid pan', [0, 1]), {
            points: [
                { beat: 40, value: 0.52, curve: 'linear', tension: 0 },
                { beat: 200, value: 0.88, curve: 'smooth', tension: 0.4 },
                { beat: TB, value: 0.4, curve: 'linear', tension: 0 },
            ],
        }),
    ];
}

function createNebulaDriftToasterLanes(nebula: NebulaDriftTracks): NebulaLane[] {
    const { toasterFolder } = nebula;
    return [
        Object.assign(mkLane(toasterFolder.id, 'delayMix', 'Toast delay', [0, 1]), {
            points: [
                { beat: S.build1, value: 0.06, curve: 'linear', tension: 0 },
                { beat: S.peak, value: 0.42, curve: 'exponential', tension: 0.35 },
                { beat: S.breakdown, value: 0.55, curve: 'linear', tension: 0 },
                { beat: TB, value: 0.12, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(toasterFolder.id, 'reverbMix', 'Toast room', [0, 1]), {
            points: [
                { beat: 0, value: 0.12, curve: 'linear', tension: 0 },
                { beat: 120, value: 0.38, curve: 'smooth', tension: 0.35 },
                { beat: S.peak, value: 0.52, curve: 'linear', tension: 0 },
                { beat: S.breakdown, value: 0.68, curve: 'linear', tension: 0 },
                { beat: TB, value: 0.22, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(toasterFolder.id, 'swing', 'Toast swing', [0, 1]), {
            points: [
                { beat: S.build1, value: 0.04, curve: 'linear', tension: 0 },
                { beat: S.peak, value: 0.22, curve: 'smooth', tension: 0.4 },
                { beat: S.breakdown, value: 0.45, curve: 'linear', tension: 0 },
                { beat: TB, value: 0.1, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(toasterFolder.id, 'masterGain', 'Toast master', [0, 2]), {
            points: [
                { beat: S.build1, value: 1.12, curve: 'linear', tension: 0 },
                { beat: S.peak, value: 1.48, curve: 'exponential', tension: 0.25 },
                { beat: S.breakdown, value: 1.02, curve: 'linear', tension: 0 },
                { beat: S.final, value: 1.32, curve: 'smooth', tension: 0.28 },
                { beat: TB, value: 1.18, curve: 'linear', tension: 0 },
            ],
        }),
    ];
}

export function createNebulaDriftPerformanceLanes(nebula: NebulaDriftTracks): NebulaLane[] {
    return [
        ...createNebulaDriftGrowlAndTextureLanes(nebula),
        ...createNebulaDriftSitarLanes(nebula),
        ...createNebulaDriftBassAndLevainLanes(nebula),
        ...createNebulaDriftToasterLanes(nebula),
    ];
}
