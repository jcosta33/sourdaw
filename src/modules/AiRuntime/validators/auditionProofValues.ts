export function isProofRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    return keys.every((key) => Object.hasOwn(value, key)) && Object.keys(value).every((key) => keys.includes(key));
}

/** The integrated loudness an audition can match gains on: measured and finite, else `null`. */
export function readAuditionLoudness(value: unknown): number | null {
    if (
        !isProofRecord(value) ||
        !hasExactKeys(value, ['status', 'metricVersion', 'unit', 'value', 'confidence']) ||
        value.status !== 'measured' ||
        value.metricVersion !== 1 ||
        value.unit !== 'LUFS' ||
        (value.confidence !== 'exact' && value.confidence !== 'estimated') ||
        typeof value.value !== 'number' ||
        !Number.isFinite(value.value)
    ) {
        return null;
    }
    return value.value;
}

/** Whether both sides of a measured pair can be loudness matched, so the pair is worth keeping. */
export function hasAuditionLoudness(audition: {
    baselineIntegratedLoudness: unknown;
    previewIntegratedLoudness: unknown;
}): boolean {
    return (
        readAuditionLoudness(audition.baselineIntegratedLoudness) !== null &&
        readAuditionLoudness(audition.previewIntegratedLoudness) !== null
    );
}
