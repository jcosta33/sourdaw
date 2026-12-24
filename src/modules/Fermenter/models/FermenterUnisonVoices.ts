/**
 * The unison voices the engine plays for a stored count, which a scene morph can leave between whole numbers.
 * The engine receives the count in single precision, truncates it and keeps it within 1 to 16.
 */
export function effectiveUnisonVoices(stored: number): number {
    const received = Math.fround(stored);
    if (Number.isNaN(received)) {
        return 1;
    }
    return Math.max(1, Math.min(16, Math.trunc(received)));
}
