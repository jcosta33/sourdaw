/**
 * Affected-unit selection planner for the shadow PR CI increment.
 *
 * It consumes the validated v2 `pr-validation-scope.json` artifact and the resolved Vitest
 * module graph (through `prAffectedUnitGraph.ts`) and records exactly one of four outcomes:
 * affected (a non-empty, budgeted selection), full (an explicit safety fallback; this increment
 * does not execute it), not-applicable (no v1 src unit inputs changed), or error (fail the job).
 *
 * No outcome means "the unit tests passed": this increment records a plan and runs no tests.
 */

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    EXISTING_RUNNER_EXCLUDED_UNIT_SPECS,
    isV1UnitSpecPath,
    openAffectedUnitGraph,
    readAffectedUnitEngineVersions,
    V1_UNIT_SPEC_ROOT,
    type AffectedUnitEngineVersions,
    type AffectedUnitGraph,
} from './prAffectedUnitGraph.ts';
import { manifestDigest, manifestDigestMatches } from './prManifestDigest.ts';
import { prUnitTestDurationsMs } from './prUnitTestDurations.ts';
import { canonicalChangedRecords, git, normalizeDiffSummary, type ChangedRecord } from './prValidationScopeCheckout.ts';

export const PLAN_FILE_NAME = 'pr-affected-unit-scope.json';
export const SCOPE_MANIFEST_FILE_NAME = 'pr-validation-scope.json';

export type AffectedUnitOutcome = 'affected' | 'full' | 'not-applicable' | 'error';

export type AffectedUnitReasonCode =
    | 'change-status-not-modified'
    | 'diff-summary-change'
    | 'global-config-input'
    | 'test-runner-input'
    | 'selector-self-change'
    | 'workflow-self-change'
    | 'existing-runner-excluded'
    | 'changed-spec-not-collected'
    | 'no-covering-spec'
    | 'no-selected-specs'
    | 'budget-spec-count'
    | 'budget-estimated-cost'
    | 'outside-v1-scope'
    | 'changed-spec-selected'
    | 'graph-affected'
    | 'scope-manifest-unreadable'
    | 'scope-manifest-invalid'
    | 'scope-manifest-version'
    | 'scope-manifest-digest-mismatch'
    | 'scope-manifest-unsafe-path'
    | 'scope-manifest-invalid-status'
    | 'scope-base-mismatch'
    | 'scope-head-mismatch'
    | 'scope-checkout-mismatch'
    | 'scope-environment-missing'
    | 'scope-git-unavailable'
    | 'graph-open-failed'
    | 'graph-selection-failed'
    | 'internal-error';

export type AffectedUnitReason = {
    code: AffectedUnitReasonCode;
    path?: string;
    detail?: string;
};

export type AffectedUnitPlanIdentity = { base: string; head: string; checkout: string };

export type AffectedUnitPlanContent = {
    version: 1;
    outcome: AffectedUnitOutcome;
    reasons: AffectedUnitReason[];
    base: string;
    head: string;
    checkout: string;
    selectedSpecs: string[];
    selectedCount: number;
    totalUnitSpecs: number | null;
    skippedCount: number | null;
    engines: AffectedUnitEngineVersions;
    scopeExclusions: { path: string; reason: string }[];
    limitations: string[];
};

export type AffectedUnitPlanManifest = AffectedUnitPlanContent & { digest: string };

export type AffectedUnitPlanSource = AffectedUnitPlanIdentity & {
    changes: readonly ChangedRecord[];
    diffSummary: readonly string[];
};

const SHA_PATTERN = /^[a-f0-9]{40}$/u;
const CHANGED_STATUS_PATTERN = /^(?:[AMDUT]|[RC]\d+)$/u;

export const MAX_SELECTED_UNIT_SPECS = 400;
export const MAX_SELECTED_UNIT_ESTIMATED_MS = 10 * 60 * 1000;
export const BASE_UNIT_SPEC_COST_MS = 1_800;

export const AFFECTED_UNIT_SCOPE_EXCLUSIONS: readonly { path: string; reason: string }[] =
    EXISTING_RUNNER_EXCLUDED_UNIT_SPECS.map((path) => ({
        path,
        reason: 'already run by the static Device write boundary census job; excluded from the v1 selectable population',
    }));

export const AFFECTED_UNIT_V1_LIMITATIONS: readonly string[] = [
    'Wide-input handling is deferred: v1 adds only runtime module-graph dependents, not specs that read changed inputs through filesystem, subprocess or non-literal dynamic imports.',
    'Type-only import edges are erased by Vite and are covered by test typechecking, not by this selection.',
    'v1 selects only unit specs under src/**; scripts/**, electron/** and tests/e2e/** are outside this plan.',
];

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

/** The selector, its manifest producer and the diff it trusts must not certify themselves. */
export const SELECTOR_INPUT_PATHS: ReadonlySet<string> = new Set([
    'scripts/prAffectedUnitPlan.ts',
    'scripts/prAffectedUnitGraph.ts',
    'scripts/prManifestDigest.ts',
    'scripts/prValidationScope.ts',
    'scripts/prValidationScopeCheckout.ts',
    'scripts/prLintPlan.ts',
    'scripts/prLintScope.ts',
    'scripts/canonicalRecord.ts',
]);

function compareText(left: string, right: string): number {
    if (left < right) {
        return -1;
    }
    return left > right ? 1 : 0;
}

function compareReasons(left: AffectedUnitReason, right: AffectedUnitReason): number {
    return (
        compareText(left.path ?? '', right.path ?? '') ||
        compareText(left.code, right.code) ||
        compareText(left.detail ?? '', right.detail ?? '')
    );
}

/** Deterministic, de-duplicated reason order for both manifests. */
export function sortAffectedUnitReasons(reasons: readonly AffectedUnitReason[]): AffectedUnitReason[] {
    const seen = new Set<string>();
    const unique: AffectedUnitReason[] = [];
    for (const reason of reasons) {
        const key = JSON.stringify([reason.code, reason.path ?? '', reason.detail ?? '']);
        if (!seen.has(key)) {
            seen.add(key);
            unique.push(reason);
        }
    }
    return unique.sort(compareReasons);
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
    changedSources: string[];
    outsideV1Reasons: AffectedUnitReason[];
};

/** Conservative input classification: only M-status, ordinary src inputs can reach the graph. */
export function classifyAffectedUnitChanges(
    changes: readonly ChangedRecord[],
    diffSummary: readonly string[]
): AffectedUnitChangeClassification {
    const fullReasons: AffectedUnitReason[] = [];
    const changedSpecs = new Set<string>();
    const changedSources = new Set<string>();
    const outsideV1Reasons: AffectedUnitReason[] = [];

    for (const change of canonicalChangedRecords(changes)) {
        if (change.status !== 'M') {
            fullReasons.push({ code: 'change-status-not-modified', path: change.path, detail: change.status });
            continue;
        }
        if (isGlobalConfigInput(change.path)) {
            fullReasons.push({ code: 'global-config-input', path: change.path });
            continue;
        }
        if (TEST_RUNNER_INPUT_PATHS.has(change.path)) {
            fullReasons.push({ code: 'test-runner-input', path: change.path });
            continue;
        }
        if (SELECTOR_INPUT_PATHS.has(change.path)) {
            fullReasons.push({ code: 'selector-self-change', path: change.path });
            continue;
        }
        if (isWorkflowInput(change.path)) {
            fullReasons.push({ code: 'workflow-self-change', path: change.path });
            continue;
        }
        if (change.path.startsWith(V1_UNIT_SPEC_ROOT)) {
            if (EXISTING_RUNNER_EXCLUDED_UNIT_SPECS.includes(change.path)) {
                fullReasons.push({ code: 'existing-runner-excluded', path: change.path });
                continue;
            }
            if (isV1UnitSpecPath(change.path)) {
                changedSpecs.add(change.path);
            } else {
                changedSources.add(change.path);
            }
            continue;
        }
        outsideV1Reasons.push({ code: 'outside-v1-scope', path: change.path });
    }

    for (const line of normalizeDiffSummary(diffSummary.join('\n'))) {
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

function makePlanContent(
    outcome: AffectedUnitOutcome,
    reasons: readonly AffectedUnitReason[],
    selectedSpecs: readonly string[],
    identity: AffectedUnitPlanIdentity,
    totalUnitSpecs: number | null,
    engines: AffectedUnitEngineVersions
): AffectedUnitPlanContent {
    const selected = outcome === 'affected' ? [...new Set(selectedSpecs)].sort(compareText) : [];
    return {
        version: 1,
        outcome,
        reasons: sortAffectedUnitReasons(reasons),
        base: identity.base,
        head: identity.head,
        checkout: identity.checkout,
        selectedSpecs: selected,
        selectedCount: selected.length,
        totalUnitSpecs,
        skippedCount: totalUnitSpecs === null ? null : totalUnitSpecs - selected.length,
        engines,
        scopeExclusions: AFFECTED_UNIT_SCOPE_EXCLUSIONS.map((entry) => ({ ...entry })),
        limitations: [...AFFECTED_UNIT_V1_LIMITATIONS],
    };
}

export function sealAffectedUnitPlan(content: AffectedUnitPlanContent): AffectedUnitPlanManifest {
    return { ...content, digest: manifestDigest(content) };
}

function errorDetail(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * Apply the v1 selection policy to an already validated manifest and one warm graph session.
 * The graph is queried once for all changed paths, then again per changed source path on the
 * same instance so a zero-covering source can be named without rebuilding the graph.
 */
export async function buildAffectedUnitPlan(
    source: AffectedUnitPlanSource,
    graph: AffectedUnitGraph
): Promise<AffectedUnitPlanContent> {
    const identity: AffectedUnitPlanIdentity = {
        base: source.base,
        head: source.head,
        checkout: source.checkout,
    };
    const make = (
        outcome: AffectedUnitOutcome,
        reasons: readonly AffectedUnitReason[],
        selectedSpecs: readonly string[] = []
    ) => makePlanContent(outcome, reasons, selectedSpecs, identity, graph.totalUnitSpecs, graph.engineVersions);

    const classification = classifyAffectedUnitChanges(source.changes, source.diffSummary);

    if (classification.fullReasons.length > 0) {
        return make('full', classification.fullReasons);
    }
    if (classification.changedSpecs.length === 0 && classification.changedSources.length === 0) {
        return make('not-applicable', classification.outsideV1Reasons);
    }

    const queryPaths = [...new Set([...classification.changedSources, ...classification.changedSpecs])].sort(
        compareText
    );
    let combined: string[];
    try {
        combined = await graph.selectForPaths(queryPaths);
    } catch (error) {
        return make('error', [{ code: 'graph-selection-failed', detail: errorDetail(error) }]);
    }

    const selected = new Set(combined.filter(isV1UnitSpecPath));
    const fullReasons: AffectedUnitReason[] = [];

    for (const sourcePath of classification.changedSources) {
        let related: string[];
        try {
            related = await graph.selectForPath(sourcePath);
        } catch (error) {
            return make('error', [{ code: 'graph-selection-failed', path: sourcePath, detail: errorDetail(error) }]);
        }
        if (related.length === 0) {
            fullReasons.push({ code: 'no-covering-spec', path: sourcePath });
        }
        for (const spec of related) {
            if (isV1UnitSpecPath(spec)) {
                selected.add(spec);
            }
        }
    }

    for (const specPath of classification.changedSpecs) {
        if (graph.unitSpecs.includes(specPath)) {
            selected.add(specPath);
        } else {
            fullReasons.push({ code: 'changed-spec-not-collected', path: specPath });
        }
    }

    if (selected.size === 0 && fullReasons.length === 0) {
        fullReasons.push({ code: 'no-selected-specs' });
    }
    if (fullReasons.length > 0) {
        return make('full', fullReasons);
    }

    const selectedSpecs = [...selected].sort(compareText);
    const budgetReasons = budgetFallbackReasons(selectedSpecs);
    if (budgetReasons.length > 0) {
        return make('full', budgetReasons);
    }

    const reasons: AffectedUnitReason[] = [
        ...classification.changedSpecs.map((path): AffectedUnitReason => ({ code: 'changed-spec-selected', path })),
        ...classification.changedSources.map((path): AffectedUnitReason => ({ code: 'graph-affected', path })),
        ...classification.outsideV1Reasons,
    ];
    return make('affected', reasons, selectedSpecs);
}

export class AffectedUnitPlanFailure extends Error {
    readonly reason: AffectedUnitReason;

    constructor(reason: AffectedUnitReason) {
        super(reason.detail ?? reason.code);
        this.name = 'AffectedUnitPlanFailure';
        this.reason = reason;
    }
}

export type ValidatedScopeManifest = {
    base: string;
    head: string;
    checkout: string;
    changes: ChangedRecord[];
    diffSummary: string[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSafeRepoRelativePath(path: string): boolean {
    if (path === '' || path.startsWith('/') || path.includes('\\') || path.includes('\0')) {
        return false;
    }
    if (/[\u0000-\u001f\u007f]/u.test(path)) {
        return false;
    }
    return path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function invalidManifest(detail: string): AffectedUnitPlanFailure {
    return new AffectedUnitPlanFailure({ code: 'scope-manifest-invalid', detail });
}

function readManifestSha(value: unknown, field: string): string {
    if (typeof value !== 'string' || !SHA_PATTERN.test(value)) {
        throw invalidManifest(`${field} must be a 40-character lowercase SHA`);
    }
    return value;
}

/** Validate the trusted v2 scope artifact; any failure is an `error` outcome, never "no changes". */
export function validateValidationScopeManifest(raw: unknown): ValidatedScopeManifest {
    if (!isRecord(raw)) {
        throw invalidManifest('manifest must be a JSON object');
    }
    if (raw.version !== 2) {
        throw new AffectedUnitPlanFailure({
            code: 'scope-manifest-version',
            detail: `expected version 2, received ${String(raw.version)}`,
        });
    }
    if (!manifestDigestMatches(raw)) {
        throw new AffectedUnitPlanFailure({ code: 'scope-manifest-digest-mismatch' });
    }

    const base = readManifestSha(raw.base, 'base');
    const head = readManifestSha(raw.head, 'head');
    const checkout = readManifestSha(raw.checkout, 'checkout');
    if (!Array.isArray(raw.changes) || raw.changes.length === 0) {
        throw invalidManifest('changes must be a non-empty array');
    }
    const changes: ChangedRecord[] = [];
    for (const entry of raw.changes) {
        if (!isRecord(entry) || typeof entry.path !== 'string' || typeof entry.status !== 'string') {
            throw invalidManifest('each change must be a { path, status } record');
        }
        if (!isSafeRepoRelativePath(entry.path)) {
            throw new AffectedUnitPlanFailure({ code: 'scope-manifest-unsafe-path', detail: entry.path });
        }
        if (!CHANGED_STATUS_PATTERN.test(entry.status)) {
            throw new AffectedUnitPlanFailure({
                code: 'scope-manifest-invalid-status',
                path: entry.path,
                detail: entry.status,
            });
        }
        changes.push({ path: entry.path, status: entry.status });
    }
    if (!Array.isArray(raw.diffSummary) || raw.diffSummary.some((line) => typeof line !== 'string')) {
        throw invalidManifest('diffSummary must be an array of strings');
    }

    return {
        base,
        head,
        checkout,
        changes: canonicalChangedRecords(changes),
        diffSummary: normalizeDiffSummary(raw.diffSummary.join('\n')),
    };
}

export type AffectedUnitPlanRun = { manifest: AffectedUnitPlanManifest; exitCode: 0 | 1 };

function missingEnvironment(env: Readonly<Record<string, string | undefined>>, key: string): boolean {
    const value = env[key];
    return typeof value !== 'string' || value === '' || !SHA_PATTERN.test(value);
}

/** Read the workspace artifact, bind it to the checkout, run the graph policy and seal the plan. */
export async function planAffectedUnits(
    root: string,
    env: Readonly<Record<string, string | undefined>>
): Promise<AffectedUnitPlanRun> {
    const engines = readAffectedUnitEngineVersions();
    let base = env.BASE_SHA ?? '';
    let head = env.HEAD_SHA ?? '';
    let checkout = '';
    let totalUnitSpecs: number | null = null;

    const identity = (): AffectedUnitPlanIdentity => ({ base, head, checkout });
    const failed = (reason: AffectedUnitReason): AffectedUnitPlanRun => ({
        manifest: sealAffectedUnitPlan(makePlanContent('error', [reason], [], identity(), totalUnitSpecs, engines)),
        exitCode: 1,
    });

    try {
        for (const key of ['BASE_SHA', 'HEAD_SHA', 'GITHUB_SHA']) {
            if (missingEnvironment(env, key)) {
                return failed({
                    code: 'scope-environment-missing',
                    detail: `${key} must be a 40-character SHA`,
                });
            }
        }

        let scopeText: string;
        try {
            scopeText = readFileSync(join(root, SCOPE_MANIFEST_FILE_NAME), 'utf8');
        } catch (error) {
            return failed({ code: 'scope-manifest-unreadable', detail: errorDetail(error) });
        }
        let raw: unknown;
        try {
            raw = JSON.parse(scopeText);
        } catch {
            return failed({ code: 'scope-manifest-unreadable', detail: 'manifest is not valid JSON' });
        }

        let scope: ValidatedScopeManifest;
        try {
            scope = validateValidationScopeManifest(raw);
        } catch (error) {
            if (error instanceof AffectedUnitPlanFailure) {
                return failed(error.reason);
            }
            throw error;
        }

        base = scope.base;
        head = scope.head;
        checkout = scope.checkout;

        if (env.BASE_SHA !== scope.base) {
            return failed({
                code: 'scope-base-mismatch',
                detail: `BASE_SHA ${env.BASE_SHA ?? ''} does not match manifest base ${scope.base}`,
            });
        }
        if (env.HEAD_SHA !== scope.head) {
            return failed({
                code: 'scope-head-mismatch',
                detail: `HEAD_SHA ${env.HEAD_SHA ?? ''} does not match manifest head ${scope.head}`,
            });
        }

        let gitHead: string;
        try {
            gitHead = git(root, ['rev-parse', 'HEAD']).trim();
        } catch (error) {
            return failed({ code: 'scope-git-unavailable', detail: errorDetail(error) });
        }
        if (gitHead !== scope.checkout) {
            return failed({
                code: 'scope-checkout-mismatch',
                detail: `git HEAD ${gitHead} does not match manifest checkout ${scope.checkout}`,
            });
        }
        if (env.GITHUB_SHA !== scope.checkout) {
            return failed({
                code: 'scope-checkout-mismatch',
                detail: `GITHUB_SHA ${env.GITHUB_SHA ?? ''} does not match manifest checkout ${scope.checkout}`,
            });
        }

        let graph: AffectedUnitGraph;
        try {
            graph = await openAffectedUnitGraph(root);
        } catch (error) {
            return failed({ code: 'graph-open-failed', detail: errorDetail(error) });
        }
        totalUnitSpecs = graph.totalUnitSpecs;

        let content: AffectedUnitPlanContent;
        try {
            content = await buildAffectedUnitPlan(scope, graph);
        } catch (error) {
            content = makePlanContent(
                'error',
                [{ code: 'internal-error', detail: errorDetail(error) }],
                [],
                identity(),
                totalUnitSpecs,
                engines
            );
        }

        try {
            await graph.close();
        } catch (error) {
            return failed({ code: 'internal-error', detail: `Vitest close failed: ${errorDetail(error)}` });
        }

        return { manifest: sealAffectedUnitPlan(content), exitCode: content.outcome === 'error' ? 1 : 0 };
    } catch (error) {
        return failed({
            code: 'internal-error',
            detail: errorDetail(error),
        });
    }
}

function oneLine(text: string): string {
    return text.replace(/\s+/gu, ' ').trim();
}

function outputValue(value: number | null): string {
    return value === null ? '' : String(value);
}

export function renderAffectedUnitOutputs(manifest: AffectedUnitPlanManifest): string {
    return [
        `outcome=${manifest.outcome}`,
        `selectedCount=${outputValue(manifest.selectedCount)}`,
        `totalUnitSpecs=${outputValue(manifest.totalUnitSpecs)}`,
        `skippedCount=${outputValue(manifest.skippedCount)}`,
        '',
    ].join('\n');
}

function reasonLine(reason: AffectedUnitReason): string {
    const path = reason.path === undefined ? '' : ` \`${reason.path}\``;
    const detail = reason.detail === undefined ? '' : ` — ${oneLine(reason.detail)}`;
    return `- \`${reason.code}\`${path}${detail}`;
}

export function renderAffectedUnitStepSummary(manifest: AffectedUnitPlanManifest): string {
    const lines: string[] = [];
    lines.push('## Affected unit selection — shadow planning only');
    lines.push('');
    lines.push(
        '**Shadow only:** this job plans a possible affected-unit selection. It runs no unit tests, is not in `validation-gate`, and makes no unit-test or coverage claim. Nightly remains the complete unit-suite and coverage authority.'
    );
    lines.push('');
    lines.push(`- **Outcome:** \`${manifest.outcome}\``);
    lines.push(
        `- **Selected:** ${outputValue(manifest.selectedCount)} of ${outputValue(manifest.totalUnitSpecs)} v1 unit specs`
    );
    lines.push(`- **Skipped by this plan:** ${outputValue(manifest.skippedCount)}`);
    lines.push(`- **Base:** \`${manifest.base}\``);
    lines.push(`- **Head:** \`${manifest.head}\``);
    lines.push(`- **Checkout:** \`${manifest.checkout}\``);
    lines.push(`- **Engines:** vitest ${manifest.engines.vitest}, vite ${manifest.engines.vite}`);
    if (manifest.outcome === 'not-applicable') {
        lines.push('');
        lines.push('No v1 `src/**` unit input changed. This is not a passing test result.');
    } else if (manifest.outcome === 'full') {
        lines.push('');
        lines.push(
            'A safety fallback is required. This shadow increment does not execute a full fallback, so no unit tests ran.'
        );
    } else if (manifest.outcome === 'error') {
        lines.push('');
        lines.push('The plan failed. This job fails; the condition is not converted into a fallback or a pass.');
    }
    lines.push('');
    lines.push('### Reasons');
    lines.push('');
    lines.push(...(manifest.reasons.length === 0 ? ['- None.'] : manifest.reasons.map(reasonLine)));
    if (manifest.scopeExclusions.length > 0) {
        lines.push('');
        lines.push('### Scope exclusions');
        lines.push('');
        for (const exclusion of manifest.scopeExclusions) {
            lines.push(`- \`${exclusion.path}\` — ${exclusion.reason}`);
        }
    }
    lines.push('');
    lines.push('### Known limits');
    lines.push('');
    for (const limitation of manifest.limitations) {
        lines.push(`- ${limitation}`);
    }
    lines.push('');
    return `${lines.join('\n')}\n`;
}

function workflowCommandData(text: string): string {
    return text.replace(/%/gu, '%25').replace(/\r/gu, '%0D').replace(/\n/gu, '%0A');
}

export function renderAffectedUnitAnnotations(manifest: AffectedUnitPlanManifest): string[] {
    const title = 'Affected unit selection (shadow)';
    const reasons = manifest.reasons
        .map((reason) => (reason.path === undefined ? reason.code : `${reason.code} ${reason.path}`))
        .join(', ');
    if (manifest.outcome === 'error') {
        const detail = manifest.reasons.map((reason) => reason.detail ?? reason.code).join('; ');
        return [`::error title=${title}::${workflowCommandData(oneLine(detail))}`];
    }
    if (manifest.outcome === 'full') {
        return [
            `::warning title=${title}::Full fallback required (${workflowCommandData(oneLine(reasons))}). Shadow planning only: no unit tests ran.`,
        ];
    }
    if (manifest.outcome === 'not-applicable') {
        return [
            `::notice title=${title}::No v1 src unit input changed; not-applicable. Shadow planning only: no unit tests ran.`,
        ];
    }
    return [
        `::notice title=${title}::Selected ${manifest.selectedCount} of ${outputValue(manifest.totalUnitSpecs)} v1 unit specs (${workflowCommandData(oneLine(reasons))}). Shadow planning only: no unit tests ran.`,
    ];
}

async function main(): Promise<void> {
    if (process.argv[2] !== 'plan') {
        throw new Error('Expected plan');
    }
    const root = process.cwd();
    const { manifest, exitCode } = await planAffectedUnits(root, process.env);
    writeFileSync(join(root, PLAN_FILE_NAME), `${JSON.stringify(manifest, null, 2)}\n`);
    if (process.env.GITHUB_OUTPUT) {
        appendFileSync(process.env.GITHUB_OUTPUT, renderAffectedUnitOutputs(manifest));
    }
    if (process.env.GITHUB_STEP_SUMMARY) {
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, renderAffectedUnitStepSummary(manifest));
    }
    for (const annotation of renderAffectedUnitAnnotations(manifest)) {
        console.log(annotation);
    }
    console.log(JSON.stringify(manifest, null, 2));
    process.exitCode = exitCode;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        await main();
    } catch (error) {
        console.error(error);
        process.exitCode = 1;
    }
}
