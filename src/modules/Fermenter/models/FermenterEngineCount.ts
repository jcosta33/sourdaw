/**
 * The count the engine plays for a stored one, which a scene morph or a saved project can leave anywhere. The
 * engine receives it in single precision, truncates it and keeps it within 1 to `most`.
 */
export function engineCount(stored: number, most: number): number {
    const received = Math.fround(stored);
    if (Number.isNaN(received)) {
        return 1;
    }
    return Math.max(1, Math.min(most, Math.trunc(received)));
}
