type OmittableNumberRule = {
    mayOmitWhenUnmentioned?: boolean;
    keywords?: readonly string[];
    connector?: string;
};

/**
 * Whether the call may leave a number out because the request states none for it. A phrase-bound figure
 * the request leaves unbound (`expectedNumbers` null) is not stated here only when every figure it does
 * state belongs to a sibling argument; any figure left over could be this one.
 */
export function omitsUnstatedNumber(
    valueRule: OmittableNumberRule,
    assertedValue: unknown,
    expectedNumbers: readonly number[] | null,
    unclaimedFigureCount: number
): boolean {
    if (assertedValue !== undefined || valueRule.mayOmitWhenUnmentioned !== true) {
        return false;
    }
    if (expectedNumbers !== null) {
        return expectedNumbers.length === 0;
    }
    return (valueRule.keywords || valueRule.connector) !== undefined && unclaimedFigureCount === 0;
}
