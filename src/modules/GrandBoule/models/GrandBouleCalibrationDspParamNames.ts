/**
 * The DSP's own names for the two MIDI calibration values it consumes.
 *
 * `sustainThreshold` and `ccSmoothingMs` are not project-authored descriptor
 * ids because `GrandBouleMidiCalibration` is calibration state, not a preset
 * parameter. Both the live engine handle (mirroring a calibration write onto the
 * natively carried body the moment it is set) and the build-time projection
 * (folding a calibrated store into a freshly built native body) address the same
 * two `set_param` arms, so one constant keeps the two doors from spelling the
 * DSP's vocabulary twice and drifting apart.
 */
export const GRAND_BOULE_CALIBRATION_DSP_PARAM_NAMES = {
    sustainThreshold: 'sustain_threshold',
    ccSmoothingMs: 'cc_smoothing_ms',
} as const;
