export const BPM = 132;
export const TOTAL_BEATS = 448;
export const BEATS_PER_BAR = 4;
export const SEQUENCE_STEP = 0.25;
export const FINAL_TWO_BARS_START = TOTAL_BEATS - 2 * BEATS_PER_BAR;
export const LAST_BAR_START = TOTAL_BEATS - BEATS_PER_BAR;

export const SECTION = {
    intro: 0,
    groove: 32,
    lift: 96,
    breakdown: 128,
    ignition: 160,
    final: 176,
    redline: 272,
    outro: 352,
    end: TOTAL_BEATS,
} as const;

export const PERCUSSION_ENTRANCE = SECTION.groove + 8 * BEATS_PER_BAR;

export const PITCH = {
    F1: 29,
    Db2: 37,
    F2: 41,
    Ab2: 44,
    Bb2: 46,
    C3: 48,
    Db3: 49,
    Eb3: 51,
    F3: 53,
    G3: 55,
    Ab3: 56,
    Bb3: 58,
    C4: 60,
    Db4: 61,
    Eb4: 63,
    F4: 65,
    Ab4: 68,
    C5: 72,
    Db5: 73,
    Eb5: 75,
    F5: 77,
} as const;

export const SEQUENCE_PATTERN = [
    PITCH.F4,
    PITCH.C4,
    PITCH.Eb4,
    PITCH.F4,
    PITCH.Ab4,
    PITCH.C5,
    PITCH.F4,
    PITCH.Eb4,
    PITCH.C4,
    PITCH.Ab4,
    PITCH.F4,
    PITCH.Db4,
    PITCH.Eb4,
    PITCH.C4,
    PITCH.Eb4,
    PITCH.Ab4,
] as const;

export const DRUM = {
    kick: 36,
    clap: 40,
    closedHat: 42,
    openHat: 46,
    cowbell: 56,
    shaker: 70,
    rim: 37,
} as const;
