/** A level at or under this is silence: the engine reports -100 for none. */
const SILENT_DB = -99;
/** The engine flags true peaks a hair over the ceiling, so the reading turns amber only past this margin. */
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

export function isTruePeakOverCeiling(truePeakDb: number, ceilingDb: number): boolean {
    return truePeakDb > ceilingDb + TRUE_PEAK_MARGIN_DB;
}
