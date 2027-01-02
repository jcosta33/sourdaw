import { type getMixRecipeCatalog } from '#/modules/Arrangement/useCases';
import { getAgentMeasurementMetricIds } from '#/modules/AudioAnalysis/useCases';

import {
    type ExcludingPerceptualConstraint,
    type PerceptualConstraintReading,
    type PerceptualExcludedDimension,
} from '../../models/PerceptualConstraint';
import { readPerceptualDimensionOfDeviceType } from '../../models/PerceptualDimensionByDeviceType';
import { type ProjectContext } from '../../models/ProjectContext';
import { type SemanticCommandListRoleFamily } from '../../models/SemanticCommandList';
import { type VibeRunConstraintOmission } from '../../models/VibeRunPlan';
import { inScope, readConstraintReach, readParameterEditDimensions } from '../../transformers/excludedDimensionEdits';
import { hasContradictoryMetricGoals } from '../hasContradictoryMetricGoals';
import { type MetricGoal } from '../metricGoalContractTypes';
import { readArrangementRange } from '../readArrangementRange';

type MixRecipe = ReturnType<typeof getMixRecipeCatalog>['recipes'][number];

type FindVibeRecipeConstraintClashInput = {
    recipe: MixRecipe;
    targetId: string;
    role: SemanticCommandListRoleFamily;
    context: Pick<ProjectContext, 'tracks'>;
    reading: PerceptualConstraintReading;
    holds: readonly MetricGoal[];
};

function collectEditedDimensions(recipe: MixRecipe): Set<PerceptualExcludedDimension> {
    const edited = new Set<PerceptualExcludedDimension>();
    for (const step of recipe.steps) {
        if (step.kind === 'insert' && readPerceptualDimensionOfDeviceType(step.deviceType) === 'ambience') {
            edited.add('ambience');
        }
        for (const param of step.parameters) {
            for (const dimension of readParameterEditDimensions(step.deviceType, param.paramId)) {
                edited.add(dimension);
            }
        }
    }
    return edited;
}

function findMetricHoldClash(
    input: FindVibeRecipeConstraintClashInput,
    descriptor: NonNullable<MixRecipe['descriptor']>
): VibeRunConstraintOmission | null {
    if (input.holds.length === 0) {
        return null;
    }
    const range = readArrangementRange(input.context);
    const measurable = getAgentMeasurementMetricIds();
    const constraintHolds = input.holds.filter(
        (hold) => hold.source.kind === 'constraint' && hold.source.constraintId !== 'unsupported'
    );
    for (const expectation of input.recipe.metrics) {
        const metricId = measurable.find((candidate) => candidate === expectation.metric);
        if (metricId === undefined) {
            continue;
        }
        const recipeGoal: MetricGoal = {
            goalId: 'candidate',
            stepId: 'recipe',
            metricId,
            band: expectation.band ?? null,
            targetIds: [input.targetId],
            referenceTargetIds: [],
            range,
            relation: expectation.direction,
            targetValue: null,
            tolerance: 0,
            source: {
                kind: 'recipe',
                recipeId: input.recipe.id,
                catalogVersion: 0,
                recipeDigest: '',
                expectationIndex: 0,
            },
        };
        const clashed = constraintHolds.find((hold) => hasContradictoryMetricGoals([recipeGoal, hold]));
        if (
            clashed !== undefined &&
            clashed.source.kind === 'constraint' &&
            clashed.source.constraintId !== 'unsupported'
        ) {
            return {
                targetId: input.targetId,
                role: input.role,
                recipeId: input.recipe.id,
                descriptor,
                constraintId: clashed.source.constraintId,
                clause: clashed.source.clause,
                reason: 'metric-hold',
                metric: clashed.metricId,
                band: clashed.band,
                dimension: null,
            };
        }
    }
    return null;
}

function findExcludedDimensionClash(
    input: FindVibeRecipeConstraintClashInput,
    descriptor: NonNullable<MixRecipe['descriptor']>
): VibeRunConstraintOmission | null {
    const exclusions = input.reading.constraints.filter(
        (constraint): constraint is ExcludingPerceptualConstraint => constraint.protection.kind === 'exclude-dimension'
    );
    if (exclusions.length === 0) {
        return null;
    }
    const editedDimensions = collectEditedDimensions(input.recipe);
    for (const constraint of exclusions) {
        const reach = readConstraintReach(constraint, [], input.context);
        if (inScope(reach, input.targetId) && editedDimensions.has(constraint.protection.dimension)) {
            return {
                targetId: input.targetId,
                role: input.role,
                recipeId: input.recipe.id,
                descriptor,
                constraintId: constraint.constraintId,
                clause: constraint.clause,
                reason: 'excluded-dimension',
                metric: null,
                band: null,
                dimension: constraint.protection.dimension,
            };
        }
    }
    return null;
}

/**
 * Returns the first constraint clash that disqualifies a candidate recipe on one target — either
 * a metric hold contradiction or an excluded-dimension edit — or `null` when it may proceed.
 */
export function findVibeRecipeConstraintClash(
    input: FindVibeRecipeConstraintClashInput
): VibeRunConstraintOmission | null {
    const { descriptor } = input.recipe;
    if (descriptor === null) {
        return null;
    }
    return findMetricHoldClash(input, descriptor) ?? findExcludedDimensionClash(input, descriptor);
}
