/**
 * Affected-unit selection planner for the non-gating PR CI job.
 *
 * It consumes the validated v2 `pr-validation-scope.json` artifact and the resolved Vitest
 * module graph (through `prAffectedUnitGraph.ts`) and records exactly one of four outcomes:
 * affected (a non-empty, budgeted selection), full (an explicit safety fallback; the execution
 * step fails closed without launching a full suite), not-applicable (documentation-only inputs),
 * or error (the execution step fails closed).
 *
 * No outcome means "the unit tests passed": this script only records the plan.
 * `prAffectedUnitExecute.ts` validates the sealed manifest and executes only an affected
 * selection.
 */

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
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
import { budgetFallbackReasons, classifyAffectedUnitChanges } from './prAffectedUnitRules.ts';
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
        outcome: AffectedUnitPlanContent['outcome'],
        reasons: readonly AffectedUnitReason[],
        selectedSpecs: readonly string[] = []
    ) => makePlanContent(outcome, reasons, selectedSpecs, identity, graph.totalUnitSpecs, graph.engineVersions);

    const classification = classifyAffectedUnitChanges(source.changes, source.diffSummary, graph.configDependencies);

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
