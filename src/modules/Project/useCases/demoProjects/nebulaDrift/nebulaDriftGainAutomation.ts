import { mkLane } from './nebulaDriftAutomationHelpers';
import { S, TB, subDroneGainKeyframes } from './nebulaDriftConstants';

import type { NebulaDriftTracks } from './createNebulaDriftTracks';
import type { NebulaLane } from './nebulaDriftAutomationHelpers';

// Intro bed. This was 0.1 — about −20 dB — and it was the *only* thing
// sounding for the first ten bars, because every texture lane holds flat
// zero before its staggered entry and Levain High does not reach `hero`
// until beat 44. The piece read as silent until bar 11. The staircase is
// the composition and is untouched; it just has to start from an audible
// floor rather than from nothing.
const levBed = 0.34;
const dim = 0.07;
const hero = 0.84;

function createNebulaDriftPadGainLanes(nebula: NebulaDriftTracks): NebulaLane[] {
    return nebula.toasterPadTracks.map((pad, index) =>
        Object.assign(mkLane(pad.id, 'gain', `${pad.name} pad`, [0, 1]), {
            points: [
                { beat: 0, value: 0, curve: 'linear', tension: 0 },
                { beat: 70 + index, value: 0, curve: 'linear', tension: 0 },
                { beat: 98 + index, value: Math.min(1, 0.55 + (index % 5) * 0.06), curve: 'smooth', tension: 0.36 },
                { beat: S.peak, value: Math.min(1, 0.52 + (index % 4) * 0.07), curve: 'smooth', tension: 0.3 },
                { beat: S.breakdown, value: Math.min(1, 0.22 + (index % 3) * 0.05), curve: 'linear', tension: 0 },
                { beat: S.final, value: Math.min(1, 0.58 + (index % 4) * 0.05), curve: 'smooth', tension: 0.28 },
                { beat: TB, value: Math.min(1, 0.4 + (index % 5) * 0.05), curve: 'linear', tension: 0 },
            ],
        })
    );
}

function createNebulaDriftBedGainLanes(nebula: NebulaDriftTracks): NebulaLane[] {
    const { tDarkMist, tEtherealVeil, tGrainHaze, tSubDrone, tSweepHorizon, tWarmHalo } = nebula;
    return [
        Object.assign(mkLane(tSubDrone.id, 'gain', 'Sub level', [0, 0.05]), {
            points: subDroneGainKeyframes(TB),
        }),
        Object.assign(mkLane(tDarkMist.id, 'gain', 'Mist level', [0, 1]), {
            points: [
                // Dark Mist is the first texture to enter and carries the intro
                // alone. It used to start at silence and reach only 0.12 by
                // beat 10, so the opening had nothing in it. It now enters
                // already sounding and rises into the same beat-44 value the
                // rest of the arc is built on.
                { beat: 0, value: 0.2, curve: 'linear', tension: 0 },
                { beat: 10, value: 0.26, curve: 'smooth', tension: 0.35 },
                { beat: 44, value: 0.35, curve: 'smooth', tension: 0.32 },
                { beat: S.build1, value: 0.48, curve: 'linear', tension: 0 },
                { beat: S.peak, value: 0.62, curve: 'smooth', tension: 0.28 },
                { beat: S.breakdown, value: 0.2, curve: 'smooth', tension: 0.3 },
                { beat: S.final, value: 0.5, curve: 'linear', tension: 0 },
                { beat: TB, value: 0.3, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tGrainHaze.id, 'gain', 'Grain level', [0, 1]), {
            points: [
                { beat: 0, value: 0, curve: 'linear', tension: 0 },
                { beat: 22, value: 0, curve: 'linear', tension: 0 },
                { beat: 52, value: 0.35, curve: 'smooth', tension: 0.38 },
                { beat: 110, value: 0.55, curve: 'smooth', tension: 0.3 },
                { beat: S.peak, value: 0.65, curve: 'linear', tension: 0 },
                { beat: S.breakdown, value: 0.15, curve: 'smooth', tension: 0.38 },
                { beat: S.final, value: 0.5, curve: 'linear', tension: 0 },
                { beat: TB, value: 0.35, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tEtherealVeil.id, 'gain', 'Veil level', [0, 1]), {
            points: [
                { beat: 0, value: 0, curve: 'linear', tension: 0 },
                { beat: 34, value: 0, curve: 'linear', tension: 0 },
                { beat: 62, value: 0.35, curve: 'smooth', tension: 0.36 },
                { beat: 128, value: 0.55, curve: 'smooth', tension: 0.28 },
                { beat: S.peak, value: 0.65, curve: 'linear', tension: 0 },
                { beat: S.breakdown, value: 0.7, curve: 'smooth', tension: 0.32 },
                { beat: S.final, value: 0.5, curve: 'linear', tension: 0 },
                { beat: TB, value: 0.45, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tSweepHorizon.id, 'gain', 'Sweep level', [0, 1]), {
            points: [
                { beat: 0, value: 0, curve: 'linear', tension: 0 },
                { beat: 40, value: 0, curve: 'linear', tension: 0 },
                { beat: 68, value: 0.3, curve: 'smooth', tension: 0.35 },
                { beat: S.build1, value: 0.45, curve: 'linear', tension: 0 },
                { beat: 168, value: 0.6, curve: 'smooth', tension: 0.3 },
                { beat: S.breakdown, value: 0.2, curve: 'smooth', tension: 0.3 },
                { beat: TB, value: 0.4, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tWarmHalo.id, 'gain', 'Halo level', [0, 1]), {
            points: [
                { beat: 0, value: 0, curve: 'linear', tension: 0 },
                { beat: 26, value: 0, curve: 'linear', tension: 0 },
                { beat: 54, value: 0.4, curve: 'smooth', tension: 0.36 },
                { beat: 118, value: 0.6, curve: 'smooth', tension: 0.28 },
                { beat: S.peak, value: 0.72, curve: 'linear', tension: 0 },
                { beat: S.breakdown, value: 0.65, curve: 'smooth', tension: 0.3 },
                { beat: S.final, value: 0.55, curve: 'linear', tension: 0 },
                { beat: TB, value: 0.45, curve: 'linear', tension: 0 },
            ],
        }),
    ];
}

function createNebulaDriftTextureGainLanes(nebula: NebulaDriftTracks): NebulaLane[] {
    const { tGrainStutter, tMetalTick, tPluckA, tRisingMist, tWildDrift } = nebula;
    return [
        Object.assign(mkLane(tRisingMist.id, 'gain', 'Rising level', [0, 1]), {
            points: [
                { beat: 0, value: 0, curve: 'linear', tension: 0 },
                { beat: 48, value: 0, curve: 'linear', tension: 0 },
                { beat: 76, value: 0.35, curve: 'smooth', tension: 0.35 },
                { beat: 142, value: 0.55, curve: 'smooth', tension: 0.28 },
                { beat: S.peak, value: 0.65, curve: 'linear', tension: 0 },
                { beat: S.breakdown, value: 0.55, curve: 'smooth', tension: 0.32 },
                { beat: S.final, value: 0.5, curve: 'smooth', tension: 0.3 },
                { beat: TB, value: 0.4, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tWildDrift.id, 'gain', 'Wild level', [0, 1]), {
            points: [
                { beat: 0, value: 0, curve: 'linear', tension: 0 },
                { beat: 58, value: 0, curve: 'linear', tension: 0 },
                { beat: 84, value: 0.35, curve: 'smooth', tension: 0.36 },
                { beat: S.peak, value: 0.6, curve: 'smooth', tension: 0.28 },
                { beat: S.breakdown, value: 0.18, curve: 'smooth', tension: 0.34 },
                { beat: S.final, value: 0.5, curve: 'smooth', tension: 0.3 },
                { beat: TB, value: 0.35, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tGrainStutter.id, 'gain', 'Stutter level', [0, 1]), {
            points: [
                { beat: 0, value: 0, curve: 'linear', tension: 0 },
                { beat: 86, value: 0, curve: 'linear', tension: 0 },
                { beat: 112, value: 0.35, curve: 'smooth', tension: 0.38 },
                { beat: 188, value: 0.55, curve: 'smooth', tension: 0.3 },
                { beat: S.breakdown, value: 0.12, curve: 'linear', tension: 0 },
                { beat: S.final, value: 0.45, curve: 'smooth', tension: 0.32 },
                { beat: TB, value: 0.3, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tMetalTick.id, 'gain', 'Metal level', [0, 1]), {
            points: [
                { beat: 0, value: 0, curve: 'linear', tension: 0 },
                { beat: 98, value: 0, curve: 'linear', tension: 0 },
                { beat: 124, value: 0.4, curve: 'smooth', tension: 0.35 },
                { beat: S.peak, value: 0.55, curve: 'linear', tension: 0 },
                { beat: S.breakdown, value: 0.2, curve: 'smooth', tension: 0.3 },
                { beat: TB, value: 0.4, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tPluckA.id, 'gain', 'Pluck level', [0, 1]), {
            points: [
                { beat: 0, value: 0, curve: 'linear', tension: 0 },
                { beat: 78, value: 0, curve: 'linear', tension: 0 },
                { beat: 104, value: 0.4, curve: 'smooth', tension: 0.36 },
                { beat: 176, value: 0.6, curve: 'smooth', tension: 0.28 },
                { beat: S.peak, value: 0.7, curve: 'linear', tension: 0 },
                { beat: S.breakdown, value: 0.2, curve: 'linear', tension: 0 },
                { beat: S.final, value: 0.55, curve: 'smooth', tension: 0.3 },
                { beat: TB, value: 0.35, curve: 'linear', tension: 0 },
            ],
        }),
    ];
}

function createNebulaDriftLeadGainLanes(nebula: NebulaDriftTracks): NebulaLane[] {
    const { tBassGroove, tBellDust, tLeadMoog, tLeadSync, tSeqRipple } = nebula;
    return [
        Object.assign(mkLane(tBellDust.id, 'gain', 'Bell level', [0, 1]), {
            points: [
                { beat: 0, value: 0, curve: 'linear', tension: 0 },
                { beat: 92, value: 0, curve: 'linear', tension: 0 },
                { beat: 118, value: 0.35, curve: 'smooth', tension: 0.35 },
                { beat: S.peak, value: 0.5, curve: 'linear', tension: 0 },
                { beat: S.breakdown, value: 0.15, curve: 'smooth', tension: 0.3 },
                { beat: S.final, value: 0.4, curve: 'smooth', tension: 0.32 },
                { beat: TB, value: 0.3, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tSeqRipple.id, 'gain', 'Growl level', [0, 1]), {
            points: [
                { beat: 0, value: 0, curve: 'linear', tension: 0 },
                { beat: 64, value: 0, curve: 'linear', tension: 0 },
                { beat: 90, value: 0.35, curve: 'smooth', tension: 0.38 },
                { beat: S.build1, value: 0.5, curve: 'linear', tension: 0 },
                { beat: 200, value: 0.65, curve: 'smooth', tension: 0.28 },
                { beat: S.breakdown, value: 0.18, curve: 'smooth', tension: 0.32 },
                { beat: S.final, value: 0.55, curve: 'smooth', tension: 0.3 },
                { beat: TB, value: 0.4, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tLeadMoog.id, 'gain', 'Sitar level', [0, 1]), {
            points: [
                { beat: 0, value: 0, curve: 'linear', tension: 0 },
                { beat: 50, value: 0, curve: 'linear', tension: 0 },
                { beat: 78, value: 0.35, curve: 'smooth', tension: 0.35 },
                { beat: 118, value: 0.2, curve: 'linear', tension: 0 },
                { beat: 168, value: 0.75, curve: 'smooth', tension: 0.32 },
                { beat: S.breakdown, value: 0.1, curve: 'smooth', tension: 0.28 },
                { beat: 248, value: 0.25, curve: 'linear', tension: 0 },
                { beat: S.final, value: 0.7, curve: 'smooth', tension: 0.35 },
                { beat: TB, value: 0.25, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tLeadSync.id, 'gain', 'Sync lead', [0, 1]), {
            points: [
                { beat: 0, value: 0, curve: 'linear', tension: 0 },
                { beat: 84, value: 0, curve: 'linear', tension: 0 },
                { beat: 108, value: 0.3, curve: 'smooth', tension: 0.35 },
                { beat: 152, value: 0.45, curve: 'linear', tension: 0 },
                { beat: 210, value: 0.7, curve: 'smooth', tension: 0.3 },
                { beat: S.breakdown, value: 0.15, curve: 'linear', tension: 0 },
                { beat: S.final, value: 0.6, curve: 'smooth', tension: 0.32 },
                { beat: TB, value: 0.3, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tBassGroove.id, 'gain', 'Reese level', [0, 1]), {
            points: [
                { beat: 0, value: 0, curve: 'linear', tension: 0 },
                { beat: S.build1 + 6, value: 0, curve: 'linear', tension: 0 },
                { beat: S.build1 + 28, value: 0.4, curve: 'smooth', tension: 0.38 },
                { beat: S.peak, value: 0.6, curve: 'linear', tension: 0 },
                { beat: S.breakdown, value: 0.15, curve: 'smooth', tension: 0.32 },
                { beat: S.final, value: 0.5, curve: 'smooth', tension: 0.3 },
                { beat: TB, value: 0.25, curve: 'linear', tension: 0 },
            ],
        }),
    ];
}

function createNebulaDriftBusGainLanes(nebula: NebulaDriftTracks): NebulaLane[] {
    const { tLevAnswer, tLevCall, tLevHigh, tLevLow, tLevMid, toasterFolder } = nebula;
    return [
        Object.assign(mkLane(toasterFolder.id, 'gain', 'Toaster bus', [0, 1]), {
            points: [
                { beat: 0, value: 0, curve: 'linear', tension: 0 },
                { beat: 62, value: 0, curve: 'linear', tension: 0 },
                { beat: 92, value: 0.52, curve: 'smooth', tension: 0.36 },
                { beat: S.build1 + 32, value: 0.68, curve: 'smooth', tension: 0.32 },
                { beat: S.peak, value: 0.92, curve: 'linear', tension: 0 },
                { beat: S.breakdown, value: 0.38, curve: 'smooth', tension: 0.32 },
                { beat: S.final, value: 0.78, curve: 'smooth', tension: 0.3 },
                { beat: TB, value: 0.55, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tLevHigh.id, 'gain', 'Levain High spot', [0, 1]), {
            points: [
                { beat: 0, value: levBed, curve: 'linear', tension: 0 },
                { beat: 40, value: dim, curve: 'smooth', tension: 0.48 },
                { beat: 44, value: hero, curve: 'smooth', tension: 0.32 },
                { beat: 114, value: hero, curve: 'linear', tension: 0 },
                { beat: 122, value: dim, curve: 'smooth', tension: 0.3 },
                { beat: TB, value: dim, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tLevMid.id, 'gain', 'Levain Mid spot', [0, 1]), {
            points: [
                { beat: 0, value: levBed, curve: 'linear', tension: 0 },
                { beat: 40, value: dim, curve: 'smooth', tension: 0.48 },
                { beat: 118, value: dim, curve: 'linear', tension: 0 },
                { beat: 122, value: hero, curve: 'smooth', tension: 0.3 },
                { beat: 190, value: hero, curve: 'linear', tension: 0 },
                { beat: 198, value: dim, curve: 'smooth', tension: 0.3 },
                { beat: TB, value: dim, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tLevLow.id, 'gain', 'Levain Low spot', [0, 1]), {
            points: [
                { beat: 0, value: levBed, curve: 'linear', tension: 0 },
                { beat: 40, value: dim, curve: 'smooth', tension: 0.48 },
                { beat: 194, value: dim, curve: 'linear', tension: 0 },
                { beat: 198, value: hero, curve: 'smooth', tension: 0.3 },
                { beat: 266, value: hero, curve: 'linear', tension: 0 },
                { beat: 274, value: dim, curve: 'smooth', tension: 0.3 },
                { beat: TB, value: dim, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tLevCall.id, 'gain', 'Levain Call spot', [0, 1]), {
            points: [
                { beat: 0, value: levBed, curve: 'linear', tension: 0 },
                { beat: 40, value: dim, curve: 'smooth', tension: 0.48 },
                { beat: 270, value: dim, curve: 'linear', tension: 0 },
                { beat: 274, value: hero, curve: 'smooth', tension: 0.3 },
                { beat: 342, value: hero, curve: 'linear', tension: 0 },
                { beat: 350, value: dim, curve: 'smooth', tension: 0.3 },
                { beat: TB, value: dim, curve: 'linear', tension: 0 },
            ],
        }),
        Object.assign(mkLane(tLevAnswer.id, 'gain', 'Levain Answer spot', [0, 1]), {
            points: [
                { beat: 0, value: levBed, curve: 'linear', tension: 0 },
                { beat: 40, value: dim, curve: 'smooth', tension: 0.48 },
                { beat: 346, value: dim, curve: 'linear', tension: 0 },
                { beat: 350, value: hero, curve: 'smooth', tension: 0.3 },
                { beat: 374, value: hero, curve: 'linear', tension: 0 },
                { beat: TB, value: dim, curve: 'smooth', tension: 0.25 },
            ],
        }),
    ];
}

export function createNebulaDriftGainLanes(nebula: NebulaDriftTracks): NebulaLane[] {
    const padLanes = createNebulaDriftPadGainLanes(nebula);
    return [
        ...createNebulaDriftBedGainLanes(nebula),
        ...createNebulaDriftTextureGainLanes(nebula),
        ...createNebulaDriftLeadGainLanes(nebula),
        ...createNebulaDriftBusGainLanes(nebula),
        ...padLanes,
    ];
}
