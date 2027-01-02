import { basename } from 'node:path';

import { compareText, sortAffectedUnitReasons, type AffectedUnitReason } from './prAffectedUnitContract.ts';
import {
    EXISTING_RUNNER_EXCLUDED_UNIT_SPECS,
    isAffectedUnitSpecRootPath,
    isV1UnitSpecPath,
} from './prAffectedUnitGraph.ts';
import { matchAffectedUnitPathTriggers } from './prAffectedUnitPathTriggers.ts';
import { isDocumentation } from './prValidationScope.ts';
import { canonicalChangedRecords, normalizeDiffSummary, type ChangedRecord } from './prValidationScopeCheckout.ts';
import { specFilePattern } from './vitestCollectionPatterns.ts';

export {
    estimateAffectedUnitCostMs,
    estimateAffectedUnitSpecCostMs,
    partitionAffectedUnitShards,
} from './prAffectedUnitShards.ts';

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
    'scripts/isolatedUnitSpecs.ts',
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
    'scripts/prAffectedUnitShards.ts',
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

/** Lint configuration and baselines that no v1 unit spec imports or reads. */
const LINT_TOOL_INPUT_PATHS = new Set([
    '.oxlintrc.json',
    '.oxlint-plugins.json',
    'oxlint-quality-baseline.json',
    'scripts/lintSizeCeilings.json',
    'scripts/rustSizeCeilings.json',
]);

function isNonV1TestSpec(path: string): boolean {
    return !isAffectedUnitSpecRootPath(path) && specFilePattern.test(path);
}

/**
 * Inputs outside the resolved unit graph: lint tooling metadata and another suite's specs.
 * Documentation and these paths have no resolved graph edges, though path triggers may still
 * select repository-scanning specs for paths like tests/e2e/.
 */
function isOutsideV1UnitInput(path: string): boolean {
    return isDocumentation(path) || LINT_TOOL_INPUT_PATHS.has(path) || isNonV1TestSpec(path);
}

export type AffectedUnitPathTriggerMatch = {
    path: string;
    spec: string;
};

export type AffectedUnitChangeClassification = {
    fullReasons: AffectedUnitReason[];
    excludedSpecReasons: AffectedUnitReason[];
    changedSpecs: string[];
    /** Non-spec graph inputs: src/scripts sources and unexempted non-root paths. */
    changedSources: string[];
    outsideV1Reasons: AffectedUnitReason[];
    pathTriggerMatches: AffectedUnitPathTriggerMatch[];
};

type DiffSummaryRepresentation = {
    addedPathCounts: Map<string, number>;
    deletedPathCounts: Map<string, number>;
    renameEndpointCounts: Map<string, number>;
    copyEndpointCounts: Map<string, number>;
};

type SummaryPathPair = {
    oldPath: string;
    newPath: string;
};

type ChangeRole = 'modified' | 'added' | 'deleted' | 'renamed-new';

type ChangeClassification =
    | { kind: 'full'; reason: AffectedUnitReason }
    | { kind: 'excluded'; reason: AffectedUnitReason }
    | { kind: 'outside'; reason: AffectedUnitReason }
    | { kind: 'v1-spec' }
    | { kind: 'v1-source' }
    | { kind: 'source' };

function bracePathSide(prefix: string, middle: string, suffix: string): string {
    if (middle === '') {
        if (prefix.endsWith('/') && suffix.startsWith('/')) {
            return `${prefix}${suffix.slice(1)}`;
        }
        return `${prefix}${suffix}`;
    }
    return `${prefix}${middle}${suffix}`;
}

function regularCreateModePath(line: string): string | undefined {
    const create = /^create mode (?:100644|100755) (.+)$/u.exec(line);
    return create === null ? undefined : create[1];
}

function regularDeleteModePath(line: string): string | undefined {
    const remove = /^delete mode (?:100644|100755) (.+)$/u.exec(line);
    return remove === null ? undefined : remove[1];
}

function regularCreateModePathsFrom(summaryLines: readonly string[]): Set<string> {
    const paths = new Set<string>();
    for (const line of summaryLines) {
        const path = regularCreateModePath(line);
        if (path !== undefined) {
            paths.add(path);
        }
    }
    return paths;
}

function incrementCount(counts: Map<string, number>, key: string): void {
    counts.set(key, (counts.get(key) ?? 0) + 1);
}

function pathCounts(
    changes: readonly ChangedRecord[],
    matches: (change: ChangedRecord) => boolean
): Map<string, number> {
    const counts = new Map<string, number>();
    for (const change of changes) {
        if (!matches(change)) {
            continue;
        }
        incrementCount(counts, change.path);
    }
    return counts;
}

function endpointCounts(changes: readonly ChangedRecord[], statusPrefix: 'R' | 'C'): Map<string, number> {
    return pathCounts(changes, (change) => change.status.startsWith(statusPrefix));
}

function diffSummaryRepresentation(changes: readonly ChangedRecord[]): DiffSummaryRepresentation {
    return {
        addedPathCounts: pathCounts(changes, (change) => change.status === 'A'),
        deletedPathCounts: pathCounts(changes, (change) => change.status === 'D'),
        renameEndpointCounts: endpointCounts(changes, 'R'),
        copyEndpointCounts: endpointCounts(changes, 'C'),
    };
}

function bracePathPair(body: string): SummaryPathPair | undefined {
    const open = body.indexOf('{');
    const close = body.indexOf('}');
    if (open < 0 || close < 0 || open !== body.lastIndexOf('{') || close !== body.lastIndexOf('}') || close < open) {
        return undefined;
    }

    const parts = body.slice(open + 1, close).split(' => ');
    if (parts.length !== 2) {
        return undefined;
    }
    const oldPart = parts[0] ?? '';
    const newPart = parts[1] ?? '';
    if (oldPart === '' && newPart === '') {
        return undefined;
    }

    const prefix = body.slice(0, open);
    const suffix = body.slice(close + 1);
    const oldPath = bracePathSide(prefix, oldPart, suffix);
    const newPath = bracePathSide(prefix, newPart, suffix);
    if (oldPath === '' || newPath === '' || oldPath === newPath) {
        return undefined;
    }
    return { oldPath, newPath };
}

function splitPathPair(body: string): SummaryPathPair | undefined {
    if (body.includes('"')) {
        return undefined;
    }
    if (body.includes('{') || body.includes('}')) {
        return bracePathPair(body);
    }

    const parts = body.split(' => ');
    if (parts.length !== 2) {
        return undefined;
    }
    const oldPath = parts[0] ?? '';
    const newPath = parts[1] ?? '';
    if (oldPath === '' || newPath === '') {
        return undefined;
    }
    return { oldPath, newPath };
}

function summaryPathPair(line: string): SummaryPathPair | undefined {
    const summary = /^(?:rename|copy) (.+) \(\d+%\)$/u.exec(line);
    if (summary === null) {
        return undefined;
    }
    return splitPathPair(summary[1] ?? '');
}

function consumePathPair(pair: SummaryPathPair, endpointCounts: Map<string, number>): boolean {
    if (pair.oldPath === pair.newPath) {
        return false;
    }
    const oldCount = endpointCounts.get(pair.oldPath) ?? 0;
    const newCount = endpointCounts.get(pair.newPath) ?? 0;
    if (oldCount === 0 || newCount === 0) {
        return false;
    }
    endpointCounts.set(pair.oldPath, oldCount - 1);
    endpointCounts.set(pair.newPath, newCount - 1);
    return true;
}

function consumeEndpoint(path: string, endpointCounts: Map<string, number>): boolean {
    const remaining = endpointCounts.get(path) ?? 0;
    if (remaining === 0) {
        return false;
    }
    endpointCounts.set(path, remaining - 1);
    return true;
}

/** Accept a non-rename/non-delete summary line against matching change records, consuming each matching record once. */
function consumeDiffSummaryLine(line: string, representation: DiffSummaryRepresentation): boolean {
    if (line.startsWith('copy ')) {
        const pair = summaryPathPair(line);
        return pair !== undefined && consumePathPair(pair, representation.copyEndpointCounts);
    }

    const createPath = regularCreateModePath(line);
    if (createPath !== undefined) {
        return consumeEndpoint(createPath, representation.addedPathCounts);
    }

    return false;
}

function resolveChangeRole(
    change: ChangedRecord,
    renameOldPathCounts: Map<string, number>,
    renameNewPathCounts: Map<string, number>
): ChangeRole | undefined {
    if (change.status === 'M') {
        return 'modified';
    }
    if (change.status === 'A') {
        return 'added';
    }
    if (change.status === 'D') {
        return 'deleted';
    }
    if (change.status.startsWith('R')) {
        if (consumeEndpoint(change.path, renameOldPathCounts)) {
            return 'deleted';
        }
        if (consumeEndpoint(change.path, renameNewPathCounts)) {
            return 'renamed-new';
        }
    }
    return undefined;
}

function classifyGuardedPath(path: string, configDependencySet: ReadonlySet<string>): ChangeClassification {
    if (isGlobalConfigInput(path)) {
        return { kind: 'full', reason: { code: 'global-config-input', path } };
    }
    if (configDependencySet.has(path)) {
        return {
            kind: 'full',
            reason: {
                code: 'global-config-input',
                path,
                detail: 'resolved Vite config dependency',
            },
        };
    }
    if (TEST_RUNNER_INPUT_PATHS.has(path)) {
        return { kind: 'full', reason: { code: 'test-runner-input', path } };
    }
    if (isSelectorInputPath(path)) {
        return { kind: 'full', reason: { code: 'selector-self-change', path } };
    }
    if (isWorkflowInput(path)) {
        return { kind: 'full', reason: { code: 'workflow-self-change', path } };
    }
    if (isOutsideV1UnitInput(path)) {
        return { kind: 'outside', reason: { code: 'outside-v1-scope', path } };
    }
    if (isAffectedUnitSpecRootPath(path)) {
        if (EXISTING_RUNNER_EXCLUDED_UNIT_SPECS.includes(path)) {
            return { kind: 'excluded', reason: { code: 'existing-runner-excluded', path } };
        }
        if (isV1UnitSpecPath(path)) {
            return { kind: 'v1-spec' };
        }
        return { kind: 'v1-source' };
    }
    return { kind: 'source' };
}

function inputAdmissionFailure(
    path: string,
    isAdded: boolean,
    regularCreateModePaths: ReadonlySet<string>
): AffectedUnitReason | undefined {
    if (path.includes('?') || path.includes('#')) {
        return {
            code: 'graph-path-unsupported',
            path,
            detail: 'Vitest related query treats ? and # as query or fragment',
        };
    }
    if (isAdded && !regularCreateModePaths.has(path)) {
        return {
            code: 'added-file-mode-unproven',
            path,
            detail: 'missing create mode 100644 or 100755 summary',
        };
    }
    return undefined;
}

function recordMatchedTriggers(
    path: string,
    seenTriggerKeys: Set<string>,
    pathTriggerMatches: AffectedUnitPathTriggerMatch[]
): number {
    const matchedTriggers = matchAffectedUnitPathTriggers(path);
    for (const trigger of matchedTriggers) {
        const key = `${path}\0${trigger.spec}`;
        if (!seenTriggerKeys.has(key)) {
            seenTriggerKeys.add(key);
            pathTriggerMatches.push({ path, spec: trigger.spec });
        }
    }
    return matchedTriggers.length;
}

/**
 * Classify changed paths for v1: modified inputs, added files, and the new paths of verified
 * renames pass the safety checks into graph classification, and every input outside src that is
 * not documentation or a proven v1-independent tooling/test/legal path does too. Those proven
 * classes are not-applicable; deletions and rename source paths pass path guards and are then
 * dropped from graph queries. Unsupported statuses (including unexplained rename records) and
 * diff-summary lines that the change records do not represent force a full fallback.
 */
export function classifyAffectedUnitChanges(
    changes: readonly ChangedRecord[],
    diffSummary: readonly string[],
    configDependencies: readonly string[] = []
): AffectedUnitChangeClassification {
    const fullReasons: AffectedUnitReason[] = [];
    const excludedSpecReasons: AffectedUnitReason[] = [];
    const changedSpecs = new Set<string>();
    const changedSources = new Set<string>();
    const outsideV1Reasons: AffectedUnitReason[] = [];
    const pathTriggerMatches: AffectedUnitPathTriggerMatch[] = [];
    const seenTriggerKeys = new Set<string>();
    const configDependencySet = new Set(configDependencies);
    const canonicalChanges = canonicalChangedRecords(changes);
    const summaryLines = normalizeDiffSummary(diffSummary.join('\n'));
    const regularCreateModePaths = regularCreateModePathsFrom(summaryLines);
    const representedByChanges = diffSummaryRepresentation(canonicalChanges);
    const renameOldPathCounts = new Map<string, number>();
    const renameNewPathCounts = new Map<string, number>();
    const regularDeleteModePathCounts = new Map<string, number>();

    for (const line of summaryLines) {
        if (line.startsWith('rename ')) {
            const pair = summaryPathPair(line);
            if (pair !== undefined && consumePathPair(pair, representedByChanges.renameEndpointCounts)) {
                incrementCount(renameOldPathCounts, pair.oldPath);
                incrementCount(renameNewPathCounts, pair.newPath);
                continue;
            }
            fullReasons.push({ code: 'diff-summary-change', detail: line });
            continue;
        }
        const deletePath = regularDeleteModePath(line);
        if (deletePath !== undefined) {
            if (consumeEndpoint(deletePath, representedByChanges.deletedPathCounts)) {
                incrementCount(regularDeleteModePathCounts, deletePath);
                continue;
            }
            fullReasons.push({ code: 'diff-summary-change', detail: line });
            continue;
        }
        if (consumeDiffSummaryLine(line, representedByChanges)) {
            continue;
        }
        fullReasons.push({ code: 'diff-summary-change', detail: line });
    }

    for (const change of canonicalChanges) {
        const role = resolveChangeRole(change, renameOldPathCounts, renameNewPathCounts);
        if (role === undefined) {
            fullReasons.push({ code: 'change-status-not-modified', path: change.path, detail: change.status });
            continue;
        }
        const classification = classifyGuardedPath(change.path, configDependencySet);
        if (classification.kind === 'full') {
            fullReasons.push(classification.reason);
            continue;
        }
        if (classification.kind === 'excluded') {
            excludedSpecReasons.push(classification.reason);
            continue;
        }
        const triggerCount = recordMatchedTriggers(change.path, seenTriggerKeys, pathTriggerMatches);
        if (classification.kind === 'outside') {
            if (triggerCount === 0) {
                outsideV1Reasons.push(classification.reason);
            }
            continue;
        }
        if (role === 'deleted') {
            if (change.status === 'D' && !consumeEndpoint(change.path, regularDeleteModePathCounts)) {
                fullReasons.push({ code: 'change-status-not-modified', path: change.path, detail: change.status });
            }
            continue;
        }
        const admissionFailure = inputAdmissionFailure(change.path, role === 'added', regularCreateModePaths);
        if (admissionFailure !== undefined) {
            fullReasons.push(admissionFailure);
            continue;
        }
        if (classification.kind === 'v1-spec') {
            changedSpecs.add(change.path);
        } else {
            changedSources.add(change.path);
        }
    }

    pathTriggerMatches.sort((left, right) => compareText(left.path, right.path) || compareText(left.spec, right.spec));

    return {
        fullReasons: sortAffectedUnitReasons(fullReasons),
        excludedSpecReasons: sortAffectedUnitReasons(excludedSpecReasons),
        changedSpecs: [...changedSpecs].sort(compareText),
        changedSources: [...changedSources].sort(compareText),
        outsideV1Reasons: sortAffectedUnitReasons(outsideV1Reasons),
        pathTriggerMatches,
    };
}
