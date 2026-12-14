export const BPM = 84;
export const TOTAL_BARS = 64;
export const TOTAL_BEATS = TOTAL_BARS * 4;

export const SECTION = {
    rainIntro: 0,
    pocketA: 32,
    lanternHook: 96,
    tapeBreak: 144,
    finalPocket: 176,
    fadeOutro: 224,
    end: TOTAL_BEATS,
} as const;

/** Kick, Snare, Closed Hat, Open Hat, Rimshot, Shaker, Tom, Perc. */
export const TOASTER_PAD_INDICES = [0, 1, 2, 3, 4, 5, 6, 11] as const;

/** Eight-bar D-Dorian cycle. Each chord lasts two bars. */
export const HARMONY = [
    { root: 2, quality: 'min9', duration: 8, bass: 38, rhodes: [50, 53, 57, 60, 64], upper: [69, 72, 76] },
    { root: 7, quality: '7', duration: 8, bass: 43, rhodes: [53, 57, 59, 64, 67], upper: [67, 71, 74] },
    { root: 0, quality: 'maj7', duration: 8, bass: 36, rhodes: [48, 52, 55, 59, 62], upper: [67, 71, 74] },
    { root: 9, quality: 'min7', duration: 8, bass: 45, rhodes: [45, 52, 55, 60, 64], upper: [64, 67, 72] },
] as const;

/** Eight-bar Tape Drop. Each chord lasts two bars. */
export const BRIDGE_HARMONY = [
    { bass: 46, rhodes: [46, 53, 57, 60, 62], upper: [65, 69, 74] },
    { bass: 45, rhodes: [45, 52, 55, 60, 64], upper: [64, 67, 72] },
    { bass: 43, rhodes: [43, 50, 53, 58, 62], upper: [62, 65, 70] },
    { bass: 45, rhodes: [45, 52, 55, 61, 64], upper: [64, 67, 73] },
] as const;
