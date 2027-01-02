/**
 * Resource-guard unit specs that inspect process ownership and refuse cleanup while
 * uninspectable same-UID runner processes exist; they must run sequentially under an
 * isolated unprivileged Linux UID.
 */
export const ISOLATED_ACCOUNT_UNIT_SPECS = [
    'scripts/__tests__/resourceGuardStorage.spec.ts',
    'scripts/__tests__/resourceGuard.spec.ts',
    'scripts/__tests__/resourceGuardShowOutput.spec.ts',
] as const;

const ISOLATED_ACCOUNT_UNIT_SPEC_SET: ReadonlySet<string> = new Set(ISOLATED_ACCOUNT_UNIT_SPECS);

export function isIsolatedAccountUnitSpec(spec: string): boolean {
    return ISOLATED_ACCOUNT_UNIT_SPEC_SET.has(spec);
}
