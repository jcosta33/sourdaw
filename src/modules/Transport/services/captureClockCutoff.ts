export function isAtOrBeforeCaptureTimestamp(
    atContextSeconds: number,
    targetContextSeconds: number,
    ...alsoComparedOperands: number[]
): boolean {
    const tolerance =
        Number.EPSILON *
        4 *
        Math.max(
            1,
            Math.abs(atContextSeconds),
            Math.abs(targetContextSeconds),
            ...alsoComparedOperands.map((operand) => Math.abs(operand))
        );
    return atContextSeconds <= targetContextSeconds + tolerance;
}

/**
 * True when `atContextSeconds` is at or before the latency-adjusted sample-zero
 * cutoff. Capture-clock timestamps cross float64 addition and subtraction (for
 * example `50.2 + 0.2 / 2` vs `50.4 - 0.1`), so the comparison allows four ULPs
 * at the operands' scale.
 */
export function isAtOrBeforeCaptureCutoff(
    atContextSeconds: number,
    sampleZeroContextSeconds: number,
    latencySeconds: number
): boolean {
    return isAtOrBeforeCaptureTimestamp(
        atContextSeconds,
        sampleZeroContextSeconds - latencySeconds,
        sampleZeroContextSeconds,
        latencySeconds
    );
}
