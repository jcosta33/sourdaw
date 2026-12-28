/**
 * Where to put a removed row back into a list that may have changed since it was taken out. The
 * captured keys are witnesses of its old neighbours, so it returns beside whichever still exists;
 * place several removed rows in captured order so each one anchors the next.
 */
export function resolveCapturedInsertionIndex(
    currentKeys: readonly string[],
    key: string,
    capturedOrder: readonly string[] | undefined
): number {
    const capturedIndex = capturedOrder?.indexOf(key) ?? -1;
    if (capturedOrder === undefined || capturedIndex < 0) {
        return currentKeys.length;
    }
    const preceding = capturedOrder.slice(0, capturedIndex).findLast((candidate) => currentKeys.includes(candidate));
    if (preceding !== undefined) {
        return currentKeys.indexOf(preceding) + 1;
    }
    const following = capturedOrder.slice(capturedIndex + 1).find((candidate) => currentKeys.includes(candidate));
    if (following !== undefined) {
        return currentKeys.indexOf(following);
    }
    return Math.min(capturedIndex, currentKeys.length);
}
