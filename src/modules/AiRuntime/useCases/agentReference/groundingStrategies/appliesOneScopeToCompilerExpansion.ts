/**
 * Whether one explicit scope stands for the compiler's expansion of its targets. A pure percent list names each
 * track once, so a call for every named track is owed whatever the route.
 */
export function appliesOneScopeToCompilerExpansion(input: {
    callCount: number;
    compilerExpandedTargets: boolean;
    inPurePercentList: boolean;
    referenceSlotCount: number;
    scopeCount: number;
}): boolean {
    return (
        input.compilerExpandedTargets &&
        input.scopeCount === 1 &&
        !(input.inPurePercentList && input.referenceSlotCount !== input.callCount)
    );
}
