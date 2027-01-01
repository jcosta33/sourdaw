// Values the DSP engine owns, repeated here so the pictures compute what it plays. Change them together.

/** The engine runs at the context's rate; the pictures are computed at this one. */
export const PICTURE_SAMPLE_RATE = 48_000;

export const DRIVE_GAIN_PER_STEP = 0.2;
export const ASYMMETRY_WEIGHT = 0.5;
export const ASYMMETRY_FLOOR = 0.001;
export const TUBE_BIAS_SCALE = 0.1;
export const TUBE_SATURATION_SHARE = 0.9;
export const MAX_BIT_DEPTH = 24;
export const MAX_RATE_DIVIDER = 64;

/** The entries of the drive curve's lookup table, and the steps walked along the curve to fill it. */
export const DRIVE_CURVE_TABLE_SIZE = 1024;
export const DRIVE_CURVE_STEPS = 1024;

export const SVF_RESONANCE_SCALE = 0.99;
export const COMB_BUFFER_SECONDS = 0.05;

export const GRAIN_BUFFER_MS = 2000;
export const GAUSSIAN_GRAIN_WIDTH = 4;
export const MAX_SPECTRAL_BLUR = 0.999;

export const LOFI_OFF_BELOW = 0.01;

/** The three short bodies are cut off after this long, whatever the rate. */
export const BODY_IR_SECONDS = 1024 / 44_100;

/** Each mode of a short body: how fast it falls, its frequency in Hz and its level. */
export const BODY_MODES = {
    ceramic: [
        { fall: 80, hz: 2200, level: 0.3 },
        { fall: 120, hz: 4400, level: 0.15 },
    ],
    wood: [
        { fall: 40, hz: 800, level: 0.4 },
        { fall: 60, hz: 1600, level: 0.2 },
    ],
    metal: [
        { fall: 15, hz: 3500, level: 0.25 },
        { fall: 25, hz: 7000, level: 0.1 },
        { fall: 50, hz: 1200, level: 0.15 },
    ],
} as const;

export const SPRING_STAGES = 100;
export const SPRING_DISPERSION = 0.63;
export const SPRING_TRANSITION_HZ = 4216;
