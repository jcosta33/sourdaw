/**
 * Path-prefix and exact-path triggers for repository-scanning unit specs whose
 * inputs are read via filesystem traversal, git history, or TypeScript AST parsing
 * rather than static ES module imports visible in Vitest's module graph.
 */

export type AffectedUnitPathTrigger = {
    readonly spec: string;
    readonly prefixes: readonly string[];
    readonly exactPaths?: readonly string[];
    readonly reason: string;
};

export const AFFECTED_UNIT_PATH_TRIGGERS: readonly AffectedUnitPathTrigger[] = [
    {
        spec: 'scripts/__tests__/checkBarrelMockCoverage.spec.ts',
        prefixes: ['src/'],
        reason: 'scans src/ contract barrels and vi.mock factories across the module graph',
    },
    {
        spec: 'scripts/__tests__/checkReleaseInventory.spec.ts',
        prefixes: ['release/', 'public/legal/', 'public/wasm/', 'build/icons/'],
        exactPaths: [
            'public/icon.png',
            'public/icon-transparent.png',
            'public/icon-192.png',
            'public/favicon.ico',
            'sourdaw.png',
        ],
        reason: 'verifies release inventory, legal notices, WASM assets, and packaged icons',
    },
    {
        spec: 'scripts/__tests__/e2eRuntimeModuleImports.spec.ts',
        prefixes: ['tests/e2e/'],
        reason: 'audits runtime module imports across tests/e2e/ Playwright specs',
    },
    {
        spec: 'scripts/__tests__/e2eSharedTestFixture.spec.ts',
        prefixes: ['tests/e2e/'],
        reason: 'enforces shared E2E fixture imports across tests/e2e/ Playwright specs',
    },
    {
        spec: 'scripts/__tests__/e2eDevServerOnlySpecs.spec.ts',
        prefixes: ['tests/e2e/'],
        reason: 'validates tests/e2e/ dev-server-only spec census entries',
    },
    {
        spec: 'scripts/__tests__/e2eLaunchOverlayBound.spec.ts',
        prefixes: ['tests/e2e/'],
        reason: 'enforces launch overlay wait bounds across tests/e2e/ Playwright specs',
    },
    {
        spec: 'scripts/__tests__/savedProjectStatePaths.spec.ts',
        prefixes: ['src/'],
        reason: 'verifies persisted project state surface classifications against tracked src/ paths',
    },
];

function matchesTrigger(trigger: AffectedUnitPathTrigger, path: string): boolean {
    if (trigger.exactPaths?.includes(path) === true) {
        return true;
    }
    return trigger.prefixes.some((prefix) => path.startsWith(prefix));
}

export function matchAffectedUnitPathTriggers(path: string): readonly AffectedUnitPathTrigger[] {
    return AFFECTED_UNIT_PATH_TRIGGERS.filter((trigger) => matchesTrigger(trigger, path));
}
