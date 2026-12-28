function isFiniteNonNegativeNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/**
 * Project admission and take hydration share the take's timeline range law:
 * a finite, non-negative rectangle whose end never precedes its start. A
 * zero-length range stays valid.
 */
export function isValidTakeRange(value: object): boolean {
    return (
        'startBeat' in value &&
        isFiniteNonNegativeNumber(value.startBeat) &&
        'endBeat' in value &&
        isFiniteNonNegativeNumber(value.endBeat) &&
        value.endBeat >= value.startBeat
    );
}
