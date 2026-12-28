import { basename } from 'node:path';

import {
    BASE_UNIT_SPEC_COST_MS,
    MAX_SELECTED_UNIT_ESTIMATED_MS,
    MAX_SELECTED_UNIT_SPECS,
    compareText,
    sortAffectedUnitReasons,
    type AffectedUnitReason,
} from './prAffectedUnitContract.ts';
import { EXISTING_RUNNER_EXCLUDED_UNIT_SPECS, isV1UnitSpecPath, V1_UNIT_SPEC_ROOT } from './prAffectedUnitGraph.ts';
import { prUnitTestDurationsMs } from './prUnitTestDurations.ts';
import { isDocumentation } from './prValidationScope.ts';
import { canonicalChangedRecords, normalizeDiffSummary, type ChangedRecord } from './prValidationScopeCheckout.ts';

const ROOT_VITE_CONFIG_FILES = new Set([
    'vite.config.ts',
    'vite.config.js',
    'vite.config.mjs',
    'vite.config.mts',
    'vite.config.cjs',
    'vitest.config.ts',
    'vitest.config.js',
    'vitest.config.mjs',
    'vitest.config.mts',
    'vitest.config.cjs',
    'vitest.workspace.ts',
    'vitest.workspace.js',
    'vitest.workspace.mjs',
    'vitest.workspace.mts',
]);
const LOCKFILE_NAMES = new Set(['pnpm-lock.yaml', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock']);
const PACKAGE_MANAGER_CONFIG_FILES = new Set(['.npmrc', '.pnpmfile.cjs', 'pnpm-workspace.yaml', 'pnpm-workspace.yml']);
const NODE_VERSION_FILES = new Set(['.node-version', '.nvmrc', '.tool-versions']);

/** Test setup, config imports, runner wrappers and the collection/selection patterns they use. */
export const TEST_RUNNER_INPUT_PATHS: ReadonlySet<string> = new Set([
    'src/setupTests.ts',
    'scripts/vitestProgressSetup.ts',
    'scripts/vitestProgressDiagnostics.ts',
    'scripts/vitestProgressReporter.ts',
    'scripts/vitestChildStop.ts',
    'scripts/vitestZeroTestReport.ts',
    'scripts/runVitestZeroTestGuard.ts',
    'scripts/checkVitestCollectionScope.ts',
    'scripts/collectionScopeSupport.ts',
    'scripts/vitestCollectionPatterns.ts',
    'scripts/vitestUnitShardExclusions.ts',
    'scripts/prUnitTestDurations.ts',
    'scripts/prUnitCoverageSequencer.ts',
    'scripts/unitCoveragePaths.ts',
    'scripts/unitCoverageGate.ts',
    'scripts/basicPitchAssets.ts',
    'scripts/e2eServerIdentity.ts',
    'scripts/e2eStartupDiagnostics.ts',
    'scripts/e2eUncachedResponses.ts',
    'scripts/encodedSamplePaths.ts',
    'scripts/packagedDecoderAssets.ts',
]);

/** The selector and its manifest/diff producers must not certify themselves. */
export const SELECTOR_INPUT_PATHS: ReadonlySet<string> = new Set([
    'scripts/prAffectedUnitPlan.ts',
    'scripts/prAffectedUnitGraph.ts',
    'scripts/prAffectedUnitContract.ts',
    'scripts/prAffectedUnitRules.ts',
    'scripts/prAffectedUnitManifest.ts',
    'scripts/prManifestDigest.ts',
    'scripts/prValidationScope.ts',
    'scripts/prValidationScopeCheckout.ts',
    'scripts/prLintPlan.ts',
    'scripts/prLintScope.ts',
    'scripts/canonicalRecord.ts',
]);

const SELECTOR_INPUT_PATH_PATTERN = /^scripts\/prAffectedUnit[A-Za-z0-9]*\.ts$/u;

export function isSelectorInputPath(path: string): boolean {
    return SELECTOR_INPUT_PATHS.has(path) || SELECTOR_INPUT_PATH_PATTERN.test(path);
}

export function isGlobalConfigInput(path: string): boolean {
    if (ROOT_VITE_CONFIG_FILES.has(path)) {
        return true;
    }
    const name = basename(path);
    if (name === 'package.json' || LOCKFILE_NAMES.has(name) || PACKAGE_MANAGER_CONFIG_FILES.has(name)) {
        return true;
    }
    if (NODE_VERSION_FILES.has(name)) {
        return true;
    }
    if (/^tsconfig(?:\..+)?\.json$/u.test(name)) {
        return true;
    }
    return path.startsWith('patches/') || path.endsWith('.patch') || path.endsWith('.diff');
}

export function isWorkflowInput(path: string): boolean {
    return path.startsWith('.github/workflows/') || path.startsWith('.github/actions/');
}

export type AffectedUnitChangeClassification = {
    fullReasons: AffectedUnitReason[];
    changedSpecs: string[];
    /** Non-spec graph inputs: src sources and every non-src, non-doc path. */
    changedSources: string[];
    outsideV1Reasons: AffectedUnitReason[];
};

type DiffSummaryRepresentation = {
    addedPaths: ReadonlySet<string>;
    deletedPaths: ReadonlySet<string>;
    hasRename: boolean;
    hasCopy: boolean;
};

function isDiffSummaryRepresented(line: string, representation: DiffSummaryRepresentation): boolean {
    if (line.startsWith('rename ')) {
        return representation.hasRename;
    }
    if (line.startsWith('copy ')) {
        return representation.hasCopy;
    }

    const create = /^create mode (?:100644|100755) (.+)$/u.exec(line);
    if (create !== null) {
        const path = create[1];
        return path !== undefined && representation.addedPaths.has(path);
    }

    const remove = /^delete mode \S+ (.+)$/u.exec(line);
    if (remove !== null) {
        const path = remove[1];
        return path !== undefined && representation.deletedPaths.has(path);
    }

    return false;
}

/**
 * Classify changed paths for v1: modified inputs and added files pass the safety checks into
 * graph classification, and every non-doc input outside src does too. Documentation is the only
 * proven not-applicable class; unsupported statuses and diff-summary lines that the change
 * records do not represent force a full fallback.
 */
export function classifyAffectedUnitChanges(
    changes: readonly ChangedRecord[],
    diffSummary: readonly string[],
    configDependencies: readonly string[] = []
): AffectedUnitChangeClassification {
    const fullReasons: AffectedUnitReason[] = [];
    const changedSpecs = new Set<string>();
    const changedSources = new Set<string>();
    const outsideV1Reasons: AffectedUnitReason[] = [];
    const configDependencySet = new Set(configDependencies);
    const canonicalChanges = canonicalChangedRecords(changes);
    const summaryLines = normalizeDiffSummary(diffSummary.join('\n'));
    const regularCreateModePaths = new Set<string>();
    for (const line of summaryLines) {
        const create = /^create mode (?:100644|100755) (.+)$/u.exec(line);
        if (create !== null) {
            const path = create[1];
            if (path !== undefined) {
                regularCreateModePaths.add(path);
            }
        }
    }
    const representedByChanges: DiffSummaryRepresentation = {
        addedPaths: new Set(canonicalChanges.filter((change) => change.status === 'A').map((change) => change.path)),
        deletedPaths: new Set(canonicalChanges.filter((change) => change.status === 'D').map((change) => change.path)),
        hasRename: canonicalChanges.some((change) => change.status.startsWith('R')),
        hasCopy: canonicalChanges.some((change) => change.status.startsWith('C')),
    };
    const admitInput = (path: string): boolean => {
        if (path.includes('?') || path.includes('#')) {
            fullReasons.push({
                code: 'graph-path-unsupported',
                path,
                detail: 'Vitest related query treats ? and # as query or fragment',
            });
            return false;
        }
        if (representedByChanges.addedPaths.has(path) && !regularCreateModePaths.has(path)) {
            fullReasons.push({
                code: 'added-file-mode-unproven',
                path,
                detail: 'missing create mode 100644 or 100755 summary',
            });
            return false;
        }
        return true;
    };

    for (const change of canonicalChanges) {
        if (change.status !== 'M' && change.status !== 'A') {
            fullReasons.push({ code: 'change-status-not-modified', path: change.path, detail: change.status });
            continue;
        }
        if (isGlobalConfigInput(change.path)) {
            fullReasons.push({ code: 'global-config-input', path: change.path });
            continue;
        }
        if (configDependencySet.has(change.path)) {
            fullReasons.push({
                code: 'global-config-input',
                path: change.path,
                detail: 'resolved Vite config dependency',
            });
            continue;
        }
        if (TEST_RUNNER_INPUT_PATHS.has(change.path)) {
            fullReasons.push({ code: 'test-runner-input', path: change.path });
            continue;
        }
        if (isSelectorInputPath(change.path)) {
            fullReasons.push({ code: 'selector-self-change', path: change.path });
            continue;
        }
        if (isWorkflowInput(change.path)) {
            fullReasons.push({ code: 'workflow-self-change', path: change.path });
            continue;
        }
        if (isDocumentation(change.path)) {
            outsideV1Reasons.push({ code: 'outside-v1-scope', path: change.path });
            continue;
        }
        if (change.path.startsWith(V1_UNIT_SPEC_ROOT)) {
            if (EXISTING_RUNNER_EXCLUDED_UNIT_SPECS.includes(change.path)) {
                fullReasons.push({ code: 'existing-runner-excluded', path: change.path });
                continue;
            }
            if (isV1UnitSpecPath(change.path)) {
                if (admitInput(change.path)) {
                    changedSpecs.add(change.path);
                }
            } else if (admitInput(change.path)) {
                changedSources.add(change.path);
            }
            continue;
        }
        if (admitInput(change.path)) {
            changedSources.add(change.path);
        }
    }

    for (const line of summaryLines) {
        if (isDiffSummaryRepresented(line, representedByChanges)) {
            continue;
        }
        fullReasons.push({ code: 'diff-summary-change', detail: line });
    }

    return {
        fullReasons: sortAffectedUnitReasons(fullReasons),
        changedSpecs: [...changedSpecs].sort(compareText),
        changedSources: [...changedSources].sort(compareText),
        outsideV1Reasons: sortAffectedUnitReasons(outsideV1Reasons),
    };
}

export function estimateAffectedUnitCostMs(selectedSpecs: readonly string[]): number {
    let total = 0;
    for (const spec of selectedSpecs) {
        total += prUnitTestDurationsMs.get(spec) ?? BASE_UNIT_SPEC_COST_MS;
    }
    return total;
}

export function budgetFallbackReasons(selectedSpecs: readonly string[]): AffectedUnitReason[] {
    const reasons: AffectedUnitReason[] = [];
    if (selectedSpecs.length > MAX_SELECTED_UNIT_SPECS) {
        reasons.push({
            code: 'budget-spec-count',
            detail: `selectedCount ${selectedSpecs.length} exceeds ${MAX_SELECTED_UNIT_SPECS}`,
        });
    }
    const estimatedMs = estimateAffectedUnitCostMs(selectedSpecs);
    if (estimatedMs > MAX_SELECTED_UNIT_ESTIMATED_MS) {
        reasons.push({
            code: 'budget-estimated-cost',
            detail: `estimatedMs ${estimatedMs} exceeds ${MAX_SELECTED_UNIT_ESTIMATED_MS}`,
        });
    }
    return reasons;
}
