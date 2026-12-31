/** A level at or under this is silence: the engine reports -100 for none. */
const SILENT_DB = -99;
/** The engine's rounding flags a peak a hair over the ceiling, so one this close to it is not over. */
export const TRUE_PEAK_MARGIN_DB = 0.05;

export const NO_READING = '—';

/** A level in dB to one decimal, with a plus or a true minus sign and none on zero. */
export function formatSignedDb(db: number): string {
    const rounded = Number(db.toFixed(1));
    const size = Math.abs(rounded).toFixed(1);
    if (rounded > 0) {
        return `+${size}`;
    }
    if (rounded < 0) {
        return `−${size}`;
    }
    return size;
}

export function isSilent(db: number): boolean {
    return db <= SILENT_DB;
}

/** A loudness in LUFS, or a dash while there is none. */
export function formatLoudness(lufs: number): string {
    return isSilent(lufs) ? NO_READING : formatSignedDb(lufs);
}

/** A target as it is set, which is a whole number of LUFS. */
export function formatTarget(lufs: number): string {
    return `${lufs < 0 ? '−' : ''}${String(Math.abs(lufs))} LUFS`;
}

/** How far the short-term loudness stands over the target. */
export function overTargetDb(lufsShortTerm: number, targetLufs: number): number {
    return Math.max(0, lufsShortTerm - targetLufs);
}

/**
 * The engine judges the held peak against the ceiling it is running, which automation can move away from the
 * stored one, so its flag decides. The stored ceiling only settles a peak that rounding put over.
 */
export function isTruePeakOverCeiling(
    meters: { truepeakMax: number; truepeakExceeded: boolean },
    storedCeilingDb: number
): boolean {
    return meters.truepeakExceeded && Math.abs(meters.truepeakMax - storedCeilingDb) > TRUE_PEAK_MARGIN_DB;
}
