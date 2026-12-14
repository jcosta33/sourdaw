/**
 * Canonical defaults for Knead clip settings and per-blob tuning fields.
 *
 * Shared by `applyKneadClipState`, `ingestDspAnalysis`, and
 * `expandClipKneadState` so newly created, analyzed, and rehydrated clips stay
 * on a single source of truth.
 */
export const DEFAULT_KNEAD_CLIP_SETTINGS = {
    retuneSpeedMs: 25,
    toleranceCents: 25,
    toleranceTimeMs: 30,
    humanizePercent: 40,
    formantPreserve: true,
} as const;

export const DEFAULT_NOTE_BLOB_TUNING = {
    driftPercent: 0,
    vibratoDepthPercent: 0,
    vibratoRateHz: 0,
    formantShiftCents: 0,
    gainDb: 0,
    muted: false,
} as const;
