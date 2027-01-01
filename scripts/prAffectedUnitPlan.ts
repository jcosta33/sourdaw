/**
 * Affected-unit selection planner for the required PR CI execution.
 *
 * It consumes the validated v2 scope artifact and the resolved Vitest module graph and records
 * exactly one of five outcomes:
 * affected (a non-empty bounded selection with no coverage gap), partial (a non-empty bounded
 * subset because the complete affected set exceeds the budget, a changed input is uncovered,
 * an existing-runner-excluded spec also changed, or an individually over-budget changed v1
 * spec is deferred to Nightly),
 * full (an explicit guaranteed-full safety fallback, including when only individually over-budget
 * changed v1 specs were affected), not-applicable (no v1 unit coverage was
 * selected), or error (fail closed, including when affected specs exist but none fits the
 * budget or an individually fitting changed v1 spec is omitted by the bounded selection). Full
 * and not-applicable run no tests here; Nightly owns the complete unit suite.
 * Execution validates the sealed manifest and runs only affected or partial selections.
 */

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    MAX_SELECTED_UNIT_ESTIMATED_MS,
    PLAN_FILE_NAME,
    SCOPE_MANIFEST_FILE_NAME,
    compareText,
    makePlanContent,
    sealAffectedUnitPlan,
    type AffectedUnitPlanContent,
    type AffectedUnitPlanIdentity,
    type AffectedUnitPlanSource,
    type AffectedUnitReason,
} from './prAffectedUnitContract.ts';
import {
    isV1UnitSpecPath,
    openAffectedUnitGraph,
    readAffectedUnitEngineVersions,
    type AffectedUnitEngineVersions,
    type AffectedUnitGraph,
    type AffectedUnitGraphSelection,
} from './prAffectedUnitGraph.ts';
import {
    AffectedUnitPlanFailure,
    isInvalidEnvironmentSha,
    renderAffectedUnitAnnotations,
    renderAffectedUnitOutputs,
    renderAffectedUnitStepSummary,
    validateValidationScopeManifest,
    type AffectedUnitPlanRun,
    type ValidatedScopeManifest,
} from './prAffectedUnitManifest.ts';
import {
    boundAffectedUnitSelection,
    classifyAffectedUnitChanges,
    estimateAffectedUnitCostMs,
    type AffectedUnitChangeClassification,
} from './prAffectedUnitRules.ts';
import { git } from './prValidationScopeCheckout.ts';

export * from './prAffectedUnitContract.ts';
export * from './prAffectedUnitManifest.ts';
export * from './prAffectedUnitRules.ts';

type AffectedUnitPlanState = {
    base: string;
    head: string;
    checkout: string;
    totalUnitSpecs: number | null;
    engines: AffectedUnitEngineVersions;
};

function errorDetail(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function identityOf(state: AffectedUnitPlanState): AffectedUnitPlanIdentity {
    return { base: state.base, head: state.head, checkout: state.checkout };
}

function errorContent(state: AffectedUnitPlanState, reason: AffectedUnitReason): AffectedUnitPlanContent {
    return makePlanContent('error', [reason], [], identityOf(state), state.totalUnitSpecs, state.engines);
}

function errorRun(state: AffectedUnitPlanState, reason: AffectedUnitReason): AffectedUnitPlanRun {
    return { manifest: sealAffectedUnitPlan(errorContent(state, reason)), exitCode: 1 };
}

type BoundedAffectedSelection = {
    outcome: 'affected' | 'partial' | 'full' | 'error';
    reasons: AffectedUnitReason[];
    selectedSpecs: string[];
    affectedCount: number | null;
};

function selectBoundedAffectedUnits(
    affected: ReadonlySet<string>,
    classification: AffectedUnitChangeClassification,
    coverageGaps: readonly AffectedUnitReason[],
    coveredSources: readonly AffectedUnitReason[]
): BoundedAffectedSelection {
    const completeAffected = [...affected].sort(compareText);
    const bounded = boundAffectedUnitSelection(completeAffected, classification.changedSpecs);
    const selectedSet = new Set(bounded.selectedSpecs);
    const omittedChangedReasons: AffectedUnitReason[] = [];
    const overBudgetChangedReasons: AffectedUnitReason[] = [];
    for (const path of classification.changedSpecs) {
        if (!affected.has(path) || selectedSet.has(path)) {
            continue;
        }
        const estimatedMs = estimateAffectedUnitCostMs([path]);
        if (estimatedMs > MAX_SELECTED_UNIT_ESTIMATED_MS) {
            overBudgetChangedReasons.push({
                code: 'changed-spec-exceeds-budget',
                path,
                detail: `estimatedMs ${estimatedMs} exceeds ${MAX_SELECTED_UNIT_ESTIMATED_MS}`,
            });
        } else {
            omittedChangedReasons.push({
                code: 'changed-spec-budget-omitted',
                path,
            });
        }
    }
    if (bounded.selectedSpecs.length === 0) {
        if (omittedChangedReasons.length === 0 && overBudgetChangedReasons.length === affected.size) {
            return {
                outcome: 'full',
                reasons: [
                    ...bounded.reasons,
                    ...overBudgetChangedReasons,
                    ...coverageGaps,
                    ...classification.excludedSpecReasons,
                    ...classification.outsideV1Reasons,
                ],
                selectedSpecs: [],
                affectedCount: null,
            };
        }
        return {
            outcome: 'error',
            reasons: [
                ...bounded.reasons,
                ...omittedChangedReasons,
                ...overBudgetChangedReasons,
                { code: 'budget-subset-empty' },
                ...coverageGaps,
                ...classification.excludedSpecReasons,
                ...classification.outsideV1Reasons,
            ],
            selectedSpecs: [],
            affectedCount: bounded.affectedCount,
        };
    }

    if (omittedChangedReasons.length > 0) {
        return {
            outcome: 'error',
            reasons: [
                ...bounded.reasons,
                ...omittedChangedReasons,
                ...overBudgetChangedReasons,
                ...coverageGaps,
                ...classification.excludedSpecReasons,
                ...classification.outsideV1Reasons,
            ],
            selectedSpecs: [],
            affectedCount: bounded.affectedCount,
        };
    }

    const reasons: AffectedUnitReason[] = [
        ...bounded.reasons,
        ...overBudgetChangedReasons,
        ...coverageGaps,
        ...classification.excludedSpecReasons,
        ...classification.outsideV1Reasons,
        ...coveredSources,
        ...classification.changedSpecs
            .filter((path) => selectedSet.has(path))
            .map((path): AffectedUnitReason => ({ code: 'changed-spec-selected', path })),
    ];
    const outcome =
        bounded.reasons.length > 0 ||
        overBudgetChangedReasons.length > 0 ||
        coverageGaps.length > 0 ||
        classification.excludedSpecReasons.length > 0
            ? 'partial'
            : 'affected';
    return { outcome, reasons, selectedSpecs: bounded.selectedSpecs, affectedCount: bounded.affectedCount };
}

/**
 * Apply the v1 selection policy to an already validated manifest and one warm graph session.
 * The graph is queried once for all changed paths; that single selection supplies both the
 * affected v1 specs and the resolved dependency index used for per-source completeness.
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
        outcome: AffectedUnitPlanContent['outcome'],
        reasons: readonly AffectedUnitReason[],
        selectedSpecs: readonly string[] = [],
        affectedCount?: number | null
    ) =>
        makePlanContent(
            outcome,
            reasons,
            selectedSpecs,
            identity,
            graph.totalUnitSpecs,
            graph.engineVersions,
            affectedCount
        );

    const classification = classifyAffectedUnitChanges(source.changes, source.diffSummary, graph.configDependencies);

    if (classification.fullReasons.length > 0) {
        return make('full', [...classification.fullReasons, ...classification.excludedSpecReasons]);
    }
    if (classification.changedSpecs.length === 0 && classification.changedSources.length === 0) {
        if (classification.excludedSpecReasons.length > 0) {
            return make('full', classification.excludedSpecReasons);
        }
        if (classification.outsideV1Reasons.length > 0) {
            return make('not-applicable', classification.outsideV1Reasons, [], 0);
        }
        return make('not-applicable', [{ code: 'no-selected-specs' }], [], 0);
    }

    const queryPaths = [...new Set([...classification.changedSources, ...classification.changedSpecs])].sort(
        compareText
    );
    let selection: AffectedUnitGraphSelection;
    try {
        selection = await graph.selectAffected(queryPaths);
    } catch (error) {
        return make('error', [{ code: 'graph-selection-failed', detail: errorDetail(error) }]);
    }

    const affected = new Set<string>();
    for (const spec of selection.selectedSpecs) {
        if (isV1UnitSpecPath(spec)) {
            affected.add(spec);
        }
    }

    const coverageGaps: AffectedUnitReason[] = [];
    const coveredSources: AffectedUnitReason[] = [];
    const dependencyIndex = new Set(selection.dependencyIndex);
    for (const sourcePath of classification.changedSources) {
        if (dependencyIndex.has(sourcePath)) {
            coveredSources.push({ code: 'graph-affected', path: sourcePath });
        } else {
            coverageGaps.push({ code: 'no-covering-spec', path: sourcePath });
        }
    }

    for (const specPath of classification.changedSpecs) {
        if (graph.unitSpecs.includes(specPath)) {
            affected.add(specPath);
        } else {
            coverageGaps.push({ code: 'changed-spec-not-collected', path: specPath });
        }
    }

    if (affected.size === 0) {
        if (classification.excludedSpecReasons.length > 0) {
            return make('full', [...classification.excludedSpecReasons, ...coverageGaps]);
        }
        const reasons: AffectedUnitReason[] = [...coverageGaps, ...classification.outsideV1Reasons];
        if (reasons.length === 0) {
            reasons.push({ code: 'no-selected-specs' });
        }
        return make('not-applicable', reasons, [], 0);
    }

    const boundedSelection = selectBoundedAffectedUnits(affected, classification, coverageGaps, coveredSources);
    return make(
        boundedSelection.outcome,
        boundedSelection.reasons,
        boundedSelection.selectedSpecs,
        boundedSelection.affectedCount
    );
}

function readScopeFromDisk(root: string): ValidatedScopeManifest {
    let scopeText: string;
    try {
        scopeText = readFileSync(join(root, SCOPE_MANIFEST_FILE_NAME), 'utf8');
    } catch (error) {
        throw new AffectedUnitPlanFailure({ code: 'scope-manifest-unreadable', detail: errorDetail(error) });
    }

    let raw: unknown;
    try {
        raw = JSON.parse(scopeText);
    } catch {
        throw new AffectedUnitPlanFailure({
            code: 'scope-manifest-unreadable',
            detail: 'manifest is not valid JSON',
        });
    }
    return validateValidationScopeManifest(raw);
}

function bindScope(
    root: string,
    env: Readonly<Record<string, string | undefined>>,
    state: AffectedUnitPlanState
): ValidatedScopeManifest {
    for (const key of ['BASE_SHA', 'HEAD_SHA', 'GITHUB_SHA']) {
        if (isInvalidEnvironmentSha(env, key)) {
            throw new AffectedUnitPlanFailure({
                code: 'scope-environment-missing',
                detail: `${key} must be a 40-character SHA`,
            });
        }
    }

    const scope = readScopeFromDisk(root);
    state.base = scope.base;
    state.head = scope.head;
    state.checkout = scope.checkout;

    if (env.BASE_SHA !== scope.base) {
        throw new AffectedUnitPlanFailure({
            code: 'scope-base-mismatch',
            detail: `BASE_SHA ${env.BASE_SHA ?? ''} does not match manifest base ${scope.base}`,
        });
    }
    if (env.HEAD_SHA !== scope.head) {
        throw new AffectedUnitPlanFailure({
            code: 'scope-head-mismatch',
            detail: `HEAD_SHA ${env.HEAD_SHA ?? ''} does not match manifest head ${scope.head}`,
        });
    }

    let gitHead: string;
    try {
        gitHead = git(root, ['rev-parse', 'HEAD']).trim();
    } catch (error) {
        throw new AffectedUnitPlanFailure({ code: 'scope-git-unavailable', detail: errorDetail(error) });
    }
    if (gitHead !== scope.checkout) {
        throw new AffectedUnitPlanFailure({
            code: 'scope-checkout-mismatch',
            detail: `git HEAD ${gitHead} does not match manifest checkout ${scope.checkout}`,
        });
    }
    if (env.GITHUB_SHA !== scope.checkout) {
        throw new AffectedUnitPlanFailure({
            code: 'scope-checkout-mismatch',
            detail: `GITHUB_SHA ${env.GITHUB_SHA ?? ''} does not match manifest checkout ${scope.checkout}`,
        });
    }
    return scope;
}

async function runScopeGraphPlan(
    root: string,
    scope: ValidatedScopeManifest,
    state: AffectedUnitPlanState
): Promise<AffectedUnitPlanRun> {
    let graph: AffectedUnitGraph;
    try {
        graph = await openAffectedUnitGraph(root);
    } catch (error) {
        return errorRun(state, { code: 'graph-open-failed', detail: errorDetail(error) });
    }
    state.totalUnitSpecs = graph.totalUnitSpecs;

    let content: AffectedUnitPlanContent;
    try {
        content = await buildAffectedUnitPlan(scope, graph);
    } catch (error) {
        content = errorContent(state, { code: 'internal-error', detail: errorDetail(error) });
    }

    try {
        await graph.close();
    } catch (error) {
        return errorRun(state, { code: 'internal-error', detail: `Vitest close failed: ${errorDetail(error)}` });
    }
    return { manifest: sealAffectedUnitPlan(content), exitCode: content.outcome === 'error' ? 1 : 0 };
}

function preGraphRun(scope: ValidatedScopeManifest, state: AffectedUnitPlanState): AffectedUnitPlanRun | undefined {
    const classification = classifyAffectedUnitChanges(scope.changes, scope.diffSummary);
    if (classification.fullReasons.length > 0) {
        return {
            manifest: sealAffectedUnitPlan(
                makePlanContent(
                    'full',
                    [...classification.fullReasons, ...classification.excludedSpecReasons],
                    [],
                    identityOf(state),
                    null,
                    state.engines
                )
            ),
            exitCode: 0,
        };
    }
    return undefined;
}

/** Read the workspace artifact, bind it to the checkout, run the graph policy and seal the plan. */
export async function planAffectedUnits(
    root: string,
    env: Readonly<Record<string, string | undefined>>
): Promise<AffectedUnitPlanRun> {
    const state: AffectedUnitPlanState = {
        base: env.BASE_SHA ?? '',
        head: env.HEAD_SHA ?? '',
        checkout: '',
        totalUnitSpecs: null,
        engines: readAffectedUnitEngineVersions(),
    };
    try {
        const scope = bindScope(root, env, state);
        const preGraph = preGraphRun(scope, state);
        if (preGraph !== undefined) {
            return preGraph;
        }
        return await runScopeGraphPlan(root, scope, state);
    } catch (error) {
        if (error instanceof AffectedUnitPlanFailure) {
            return errorRun(state, error.reason);
        }
        return errorRun(state, { code: 'internal-error', detail: errorDetail(error) });
    }
}

async function main(): Promise<void> {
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
