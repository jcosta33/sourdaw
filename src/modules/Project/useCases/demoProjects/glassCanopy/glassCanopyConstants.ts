export const BPM = 74;
export const TOTAL_BEATS = 336;
export const BEATS_PER_BAR = 4;

export const SECTION = {
    firstLight: 0,
    wovenBranches: 32,
    openSky: 96,
    sunlitCanopy: 160,
    fullOrchestra: 224,
    afterglow: 272,
    finalTheme: 320,
    end: TOTAL_BEATS,
} as const;

export const HARMONY = [
    {
        root: 2,
        quality: 'maj7',
        bass: 38,
        low: [50, 57, 62],
        middle: [57, 62, 66, 69],
        high: [69, 74, 78, 81],
        air: [74, 78, 81, 86],
    },
    {
        root: 11,
        quality: 'min7',
        bass: 35,
        low: [47, 54, 59],
        middle: [54, 59, 62, 66],
        high: [66, 71, 74, 78],
        air: [71, 74, 78, 83],
    },
    {
        root: 7,
        quality: 'maj7',
        bass: 31,
        low: [43, 50, 55],
        middle: [55, 59, 62, 67],
        high: [67, 71, 74, 79],
        air: [71, 74, 79, 83],
    },
    {
        root: 9,
        quality: 'major',
        bass: 33,
        low: [45, 52, 57],
        middle: [52, 57, 61, 64],
        high: [64, 69, 73, 76],
        air: [69, 73, 76, 81],
    },
] as const;

export const THEME = [
    { offset: 0, duration: 1.5, pitch: 74 },
    { offset: 1.5, duration: 1, pitch: 78 },
    { offset: 2.5, duration: 1.5, pitch: 81 },
    { offset: 4, duration: 1, pitch: 76 },
    { offset: 5, duration: 1, pitch: 74 },
    { offset: 6, duration: 2, pitch: 71 },
    { offset: 8, duration: 1, pitch: 74 },
    { offset: 9, duration: 1, pitch: 79 },
    { offset: 10, duration: 2, pitch: 83 },
    { offset: 12, duration: 1, pitch: 81 },
    { offset: 13, duration: 1, pitch: 78 },
    { offset: 14, duration: 2, pitch: 76 },
] as const;

export const THEME_STARTS = [0, 16, 96, 112, 128, 144, 160, 176, 192, 208, 224, 240, 256, 288, 304, 320] as const;
