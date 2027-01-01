import { getMixRecipeCatalog } from '#/modules/Arrangement/useCases';
import { getExecutableAppActionEffect, parseVersionedCommandBatchEnvelope } from '#/modules/Command/useCases';
import { digest } from '#/utils/canonicalDigest';

import { type MetricGoalEvaluation } from '../models/MetricGoalAdmission';

import { bindMetricGoalsToBatch } from './bindMetricGoalsToBatch';
import { digestCommandBatchContent } from './digestCommandBatchContent';
import { unaccountedNumericRefusal } from './evaluateRequestNumericLiterals';
import { hasContradictoryMetricGoals } from './hasContradictoryMetricGoals';
import { evaluateMetricGoalCriteria } from './metricGoalAdmission/evaluateMetricGoalCriteria';
import { type MetricGoal, type MetricGoalState } from './metricGoalContractTypes';
import { readRecipeExpectationTolerance } from './metricHoldTolerances';
import { perceptualConstraintCriterionMatches } from './perceptualConstraints/perceptualConstraintInvariants';

type AdmissionInput = {
    state: MetricGoalState | null | undefined;
    commandBatch: { serialized: string; authority: Parameters<typeof parseVersionedCommandBatchEnvelope>[1] };
    currentRevision?: string;
};
type Binding = NonNullable<MetricGoalState['binding']>;
type Envelope = Extract<ReturnType<typeof parseVersionedCommandBatchEnvelope>, { status: 'valid' }>['envelope'];
type Failure = NonNullable<MetricGoalEvaluation['failure']>;
type Refusal = { failure: Failure; reason: string };
type Criterion = MetricGoalEvaluation['criteria'][number];

function nonAcousticScopeRefusal(state: MetricGoalState, envelope: Envelope): Refusal | null {
    if (!state.authorities.some((authority) => authority.kind === 'non-acoustic')) {
        return null;
    }
    const invalidAuthority = state.authorities.some(
        (authority) =>
            authority.kind === 'non-acoustic' &&
            (authority.creativeAuthority === null || authority.creativeAuthority.editDimensions.includes('processing'))
    );
    const acousticEffect = envelope.commands.some((command) => {
        const effect = getExecutableAppActionEffect(command.operation);
        return (
            effect === null ||
            effect.dimensions.some((dimension) =>
                ['processing', 'clip-audio', 'master', 'monitoring'].includes(dimension)
            )
        );
    });
    if (invalidAuthority || acousticEffect) {
        return {
            failure: 'missing',
            reason: 'A non-acoustic creative intake cannot exempt an acoustic processing plan from measured goals.',
        };
    }
    return null;
}

function blocked(criteria: Criterion[], refusal: Refusal): MetricGoalEvaluation {
    return { status: 'blocked', ...refusal, criteria };
}

function readGoalBinding(
    input: AdmissionInput,
    state: MetricGoalState,
    envelope: Envelope
): { status: 'bound'; binding: Binding } | { status: 'refused'; refusal: Refusal } {
    const binding = state.binding;
    if (
        binding === null ||
        binding.contentHash !== digestCommandBatchContent(envelope) ||
        binding.revision !== envelope.baseRevision ||
        binding.projectId !== envelope.projectId ||
        binding.runId !== envelope.runId ||
        binding.batchId !== envelope.batchId ||
        (input.currentRevision !== undefined && input.currentRevision !== binding.revision) ||
        state.authorities.some((authority) => authority.projectId !== binding.projectId)
    ) {
        return {
            status: 'refused',
            refusal: {
                failure: 'stale',
                reason: 'The metric goal proof belongs to another project, revision or command batch.',
            },
        };
    }
    const rebound = bindMetricGoalsToBatch({ state, commandBatch: input.commandBatch });
    if (JSON.stringify(rebound.binding?.prefixes) !== JSON.stringify(binding.prefixes)) {
        return {
            status: 'refused',
            refusal: { failure: 'stale', reason: 'The metric logical-step bindings do not match this command batch.' },
        };
    }
    return { status: 'bound', binding };
}

function completeGoalsRefusal(state: MetricGoalState, binding: Binding, goals: MetricGoal[]): Refusal | null {
    if (
        goals.length === 0 ||
        state.authorities.some((authority) => authority.kind !== 'literal' && authority.goals.length === 0)
    ) {
        return { failure: 'missing', reason: 'The perceptual request has no compatible frozen objective criterion.' };
    }
    if (
        state.steps.length === 0 ||
        binding.prefixes.length !== state.steps.length ||
        binding.prefixes.at(-1)?.after !== binding.contentHash
    ) {
        return { failure: 'missing', reason: 'The proposal has no complete application-bound logical mixing steps.' };
    }
    return null;
}

/**
 * A hold carries its metric's versioned tolerance and a movement goal carries zero; a goal with no
 * measurable metric is the unsupported shape, which admission blocks as incomparable, so it carries zero.
 */
function recipeToleranceMatches(goal: MetricGoal): boolean {
    if (goal.metricId === null) {
        return goal.tolerance === 0;
    }
    const expected = readRecipeExpectationTolerance(goal.metricId, goal.relation);
    return expected.status === 'read' && goal.tolerance === expected.tolerance;
}

function recipeCriterionMatches(goal: MetricGoal, catalog: ReturnType<typeof getMixRecipeCatalog>): boolean {
    if (goal.source.kind !== 'recipe') {
        return true;
    }
    const source = goal.source;
    const recipe = catalog.recipes.find((entry) => entry.id === source.recipeId);
    const expectation = recipe?.metrics[source.expectationIndex];
    return (
        recipe !== undefined &&
        recipe.origin === undefined &&
        source.catalogVersion === catalog.version &&
        source.recipeDigest === digest(recipe) &&
        expectation !== undefined &&
        (goal.metricId === null || expectation.metric === goal.metricId) &&
        (expectation.band ?? null) === goal.band &&
        expectation.direction === goal.relation &&
        recipeToleranceMatches(goal)
    );
}

const ORDERING_POLICY_METRICS = {
    'spectral-centroid-comparison-v1': 'spectralCentroid',
    'integrated-loudness-comparison-v1': 'integratedLoudness',
    'side-energy-fraction-comparison-v1': 'sideEnergyFraction',
    'crest-factor-comparison-v1': 'crestFactor',
} as const;

function policyCriterionMatches(goal: MetricGoal): boolean {
    if (goal.source.kind !== 'policy') {
        return true;
    }
    const { policyId } = goal.source;
    if (policyId === 'integrated-loudness-match-v1') {
        return (
            goal.metricId === 'integratedLoudness' &&
            goal.relation === 'match-current' &&
            goal.tolerance === 0.1 &&
            goal.band === null
        );
    }
    return (
        goal.metricId === ORDERING_POLICY_METRICS[policyId] &&
        (goal.relation === 'greater-than-current' || goal.relation === 'less-than-current') &&
        goal.tolerance === 0 &&
        goal.band === null
    );
}

function criterionSourceRefusal(goals: MetricGoal[]): Refusal | null {
    const catalog = getMixRecipeCatalog();
    for (const goal of goals) {
        if (!recipeCriterionMatches(goal, catalog)) {
            return {
                failure: 'stale',
                reason: 'The authored recipe criterion no longer matches its frozen catalog source.',
            };
        }
        if (!policyCriterionMatches(goal)) {
            return {
                failure: 'incomparable',
                reason: 'The comparison does not use its versioned application objective policy.',
            };
        }
        if (!perceptualConstraintCriterionMatches(goal)) {
            return {
                failure: 'incomparable',
                reason: 'The constraint criterion does not use its versioned perceptual invariant.',
            };
        }
    }
    return null;
}

/** Objective success is permission for one bound plan, never evidence of perceived sound quality. */
export function evaluateMetricGoalAdmission(input: AdmissionInput): MetricGoalEvaluation {
    const criteria: Criterion[] = (input.state?.authorities ?? []).flatMap((authority) =>
        authority.goals.map((goal) => ({
            ...goal,
            baseline: [],
            observed: [],
            reference: [],
            initial: [],
            final: [],
            outcome: 'not-reached',
            unmet: null,
            unit: null,
            status: 'blocked',
        }))
    );
    const state = input.state;
    if (state === null || state === undefined || state.authorities.length === 0) {
        return { status: 'not-required', failure: null, reason: null, criteria };
    }
    const parsed = parseVersionedCommandBatchEnvelope(input.commandBatch.serialized, input.commandBatch.authority);
    if (parsed.status === 'invalid') {
        return blocked(criteria, { failure: 'stale', reason: 'The metric goal has no valid command batch binding.' });
    }
    const bound = readGoalBinding(input, state, parsed.envelope);
    if (bound.status === 'refused') {
        return blocked(criteria, bound.refusal);
    }
    const binding = bound.binding;
    const unaccounted = unaccountedNumericRefusal(state, parsed.envelope);
    if (unaccounted !== null) {
        return blocked(criteria, unaccounted);
    }
    const nonAcousticScope = nonAcousticScopeRefusal(state, parsed.envelope);
    if (nonAcousticScope !== null) {
        return blocked(criteria, nonAcousticScope);
    }
    if (
        state.authorities.every(
            (authority) =>
                (authority.kind === 'literal' || authority.kind === 'non-acoustic') && authority.goals.length === 0
        )
    ) {
        return { status: 'not-required', failure: null, reason: null, criteria };
    }
    const goals = state.authorities.flatMap((authority) => authority.goals);
    const incomplete = completeGoalsRefusal(state, binding, goals);
    if (incomplete !== null) {
        return blocked(criteria, incomplete);
    }
    const sourceRefusal = criterionSourceRefusal(goals);
    if (sourceRefusal !== null) {
        return blocked(criteria, sourceRefusal);
    }
    if (hasContradictoryMetricGoals(goals)) {
        return blocked(criteria, {
            failure: 'contradictory',
            reason: 'The frozen objective criteria contradict each other on the same subjects and range.',
        });
    }
    // Every criterion is read, so a blocked batch's card shows each one's own figures; the first to fail names the refusal.
    const evaluated = evaluateMetricGoalCriteria(goals, state, binding);
    if (evaluated.refusal !== null) {
        return blocked(evaluated.criteria, evaluated.refusal);
    }
    return {
        status: 'verified',
        reason: 'The actual preview satisfies the frozen objective criteria. This does not establish perceived sound quality.',
        failure: null,
        criteria: evaluated.criteria,
    };
}
