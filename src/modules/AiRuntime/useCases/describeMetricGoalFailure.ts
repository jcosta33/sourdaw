import { getMixRecipeCatalog } from '#/modules/Arrangement/useCases';

import { type MetricGoalEvaluation } from '../models/MetricGoalAdmission';

import { type HoldViolation } from './describeRecipeHoldFailure';
import {
    OBJECTIVE_METRIC_CHANGE_UNITS,
    OBJECTIVE_METRIC_LABELS,
    OBJECTIVE_METRIC_UNITS,
} from './objectiveMetricProjection';
import { readVerdictFigures } from './readVerdictFigures';
import { withVibeUnit } from './vibeRun/withVibeUnit';

type Criterion = MetricGoalEvaluation['criteria'][number];

const GENERIC_NEXT_STEP =
    'Nothing in the project was changed. Cancel and ask for a stronger change or a different fix.';
const COMPARISON_NEXT_STEP =
    'Nothing in the project was changed. Use Re-preview to measure again, or cancel and ask for a stronger change or a different fix.';
const TARGET_NEXT_STEP = 'Nothing in the project was changed. Cancel and ask for a different adjustment or value.';
const TOLERANCE_NEXT_STEP =
    'Nothing in the project was changed. Cancel and ask for a gentler change or a different fix.';

function formatMetricName(criterion: Criterion): string {
    if (criterion.metricId === null) {
        return 'the measured value';
    }

    if (criterion.metricId === 'frequencyBandEnergy' && criterion.band !== null) {
        return `${criterion.band} band energy`;
    }

    const label = OBJECTIVE_METRIC_LABELS[criterion.metricId];

    if (criterion.band === null) {
        return label;
    }

    return `${label} (${criterion.band} band)`;
}

function readValueUnit(criterion: Criterion): string | null {
    if (criterion.unit !== null) {
        return criterion.unit;
    }

    if (criterion.metricId === null) {
        return null;
    }

    return OBJECTIVE_METRIC_UNITS[criterion.metricId];
}

function readChangeUnit(criterion: Criterion): string | null {
    if (criterion.metricId === null) {
        return criterion.unit;
    }

    return OBJECTIVE_METRIC_CHANGE_UNITS[criterion.metricId];
}

function roundDecimal(value: number): number {
    if (!Number.isFinite(value)) {
        return value;
    }

    return Number(value.toFixed(3));
}

function readRemovingRecipeDescriptor(criterion: Criterion): string | null {
    if (criterion.source.kind !== 'recipe') {
        return null;
    }

    const recipeId = criterion.source.recipeId;
    const catalog = getMixRecipeCatalog();
    const recipe = catalog.recipes.find((entry) => entry.id === recipeId);

    if (recipe === undefined || recipe.descriptor === null || recipe.metrics.length !== 1) {
        return null;
    }

    if (catalog.descriptorEffects[recipe.descriptor] !== 'removes') {
        return null;
    }

    return recipe.descriptor;
}

function directionChangePhrase(
    relation: 'decrease' | 'increase',
    from: number,
    to: number,
    unit: string | null
): string {
    const fromShown = withVibeUnit(String(from), unit);
    const toShown = withVibeUnit(String(to), unit);

    if (to === from) {
        return `stayed at ${fromShown}`;
    }

    if (relation === 'decrease' && to > from) {
        return `rose from ${fromShown} to ${toShown}`;
    }

    if (relation === 'increase' && to < from) {
        return `fell from ${fromShown} to ${toShown}`;
    }

    return `moved from ${fromShown} to ${toShown}`;
}

function findReferenceIndex(criterion: Criterion, violation: HoldViolation): number {
    if (criterion.reference.length === 0) {
        return -1;
    }

    if (criterion.reference.length === 1) {
        return 0;
    }

    if (criterion.reference.length === criterion.targetIds.length) {
        const index = criterion.targetIds.indexOf(violation.targetId);

        return index >= 0 ? index : 0;
    }

    if (criterion.relation === 'greater-than-current') {
        const failingIndex = criterion.reference.findIndex((value) => !(violation.to > value));

        return failingIndex >= 0 ? failingIndex : 0;
    }

    if (criterion.relation === 'less-than-current') {
        const failingIndex = criterion.reference.findIndex((value) => !(violation.to < value));

        return failingIndex >= 0 ? failingIndex : 0;
    }

    return 0;
}

function formatReferenceSuffix(
    criterion: Criterion,
    violation: HoldViolation,
    valueUnit: string | null,
    nameOf: (targetId: string) => string
): string {
    const index = findReferenceIndex(criterion, violation);
    const referenceValue = index >= 0 ? criterion.reference[index] : undefined;
    const referenceTargetId = index >= 0 ? criterion.referenceTargetIds[index] : undefined;

    if (referenceValue === undefined || referenceTargetId === undefined) {
        return '';
    }

    const referenceShown = withVibeUnit(String(roundDecimal(referenceValue)), valueUnit);

    return ` (${referenceShown} on ${nameOf(referenceTargetId)})`;
}

function toleranceVerb(relation: Criterion['relation']): string {
    if (relation === 'no-increase') {
        return 'rose';
    }

    if (relation === 'no-decrease') {
        return 'fell';
    }

    return 'moved';
}

function readDirectionFigures(
    relation: 'decrease' | 'increase',
    violation: HoldViolation,
    tolerance: number
): { from: number; to: number } {
    const figures = readVerdictFigures({
        from: violation.from,
        to: violation.to,
        relation,
        tolerance,
        rounding: 'decimals',
        start: 3,
    });

    if (
        violation.from === violation.to ||
        figures.from !== figures.to ||
        !Number.isFinite(violation.from) ||
        !Number.isFinite(violation.to)
    ) {
        return { from: figures.from, to: figures.to };
    }

    for (let digits = 4; digits <= 17; digits += 1) {
        const from = Number(violation.from.toFixed(digits));
        const to = Number(violation.to.toFixed(digits));

        if (from !== to) {
            return { from, to };
        }
    }

    return { from: violation.from, to: violation.to };
}

function formatOutcome(
    criterion: Criterion,
    violation: HoldViolation,
    valueUnit: string | null,
    changeUnit: string | null,
    nameOf: (targetId: string) => string
): { detail: string; nextStep: string } {
    if (criterion.relation === 'decrease' || criterion.relation === 'increase') {
        const { from, to } = readDirectionFigures(criterion.relation, violation, criterion.tolerance);
        const expected = criterion.relation === 'decrease' ? 'falling' : 'rising';
        const change = directionChangePhrase(criterion.relation, from, to, valueUnit);

        return { detail: `${change} instead of ${expected}`, nextStep: GENERIC_NEXT_STEP };
    }

    if (
        criterion.relation === 'match-current' ||
        criterion.relation === 'greater-than-current' ||
        criterion.relation === 'less-than-current'
    ) {
        const { to } = readVerdictFigures({
            from: violation.from,
            to: violation.to,
            relation: criterion.relation,
            tolerance: criterion.tolerance,
            rounding: 'decimals',
            start: 3,
        });
        const toShown = withVibeUnit(String(to), valueUnit);
        const refSuffix = formatReferenceSuffix(criterion, violation, valueUnit, nameOf);

        if (criterion.relation === 'match-current') {
            const tolShown = withVibeUnit(String(criterion.tolerance), changeUnit);

            return {
                detail: `reached ${toShown}, outside ${tolShown} of the reference${refSuffix}`,
                nextStep: COMPARISON_NEXT_STEP,
            };
        }

        const direction = criterion.relation === 'greater-than-current' ? 'above' : 'below';

        return {
            detail: `reached ${toShown}, not ${direction} the reference${refSuffix}`,
            nextStep: COMPARISON_NEXT_STEP,
        };
    }

    if (criterion.relation === 'target') {
        if (criterion.targetValue === null) {
            return { detail: '', nextStep: GENERIC_NEXT_STEP };
        }

        const { to } = readVerdictFigures({
            from: violation.from,
            to: violation.to,
            relation: criterion.relation,
            tolerance: criterion.tolerance,
            rounding: 'decimals',
            start: 3,
        });
        const toShown = withVibeUnit(String(to), valueUnit);
        const targetShown = withVibeUnit(String(roundDecimal(criterion.targetValue)), valueUnit);

        if (criterion.tolerance > 0) {
            const tolShown = withVibeUnit(String(criterion.tolerance), changeUnit);

            return {
                detail: `reached ${toShown} instead of the requested ${targetShown} (within ${tolShown})`,
                nextStep: TARGET_NEXT_STEP,
            };
        }

        return {
            detail: `reached ${toShown} instead of the requested ${targetShown}`,
            nextStep: TARGET_NEXT_STEP,
        };
    }

    if (criterion.relation === 'hold' || criterion.relation === 'no-increase' || criterion.relation === 'no-decrease') {
        const { from, to } = readVerdictFigures({
            from: violation.from,
            to: violation.to,
            relation: criterion.relation,
            tolerance: criterion.tolerance,
            rounding: 'decimals',
            start: 3,
            movement: 'printed',
        });
        const fromShown = withVibeUnit(String(from), valueUnit);
        const toShown = withVibeUnit(String(to), valueUnit);
        const tolShown = withVibeUnit(String(criterion.tolerance), changeUnit);
        const verb = toleranceVerb(criterion.relation);

        return {
            detail: `${verb} from ${fromShown} to ${toShown}, beyond the allowed ${tolShown}`,
            nextStep: TOLERANCE_NEXT_STEP,
        };
    }

    return { detail: '', nextStep: GENERIC_NEXT_STEP };
}

/**
 * Plain-language refusal for a blocked metric goal preview, stating what missed,
 * confirming nothing in the project changed, and giving the musician a next step.
 */
export function describeMetricGoalFailure(
    criterion: Criterion,
    violation: HoldViolation | null,
    nameOf: (targetId: string) => string
): string {
    if (violation === null) {
        return `This change cannot be applied because the preview did not achieve the requested goal. ${GENERIC_NEXT_STEP}`;
    }

    const valueUnit = readValueUnit(criterion);
    const changeUnit = readChangeUnit(criterion);
    const { detail, nextStep } = formatOutcome(criterion, violation, valueUnit, changeUnit, nameOf);

    if (detail === '') {
        return `This change cannot be applied because the preview did not achieve the requested goal. ${nextStep}`;
    }

    const targetName = nameOf(violation.targetId);
    const metricName = formatMetricName(criterion);
    const removingDescriptor = readRemovingRecipeDescriptor(criterion);

    if (removingDescriptor !== null) {
        return `This change cannot be applied because it did not make ${targetName} less ${removingDescriptor}: ${metricName} ${detail}. ${nextStep}`;
    }

    return `This change cannot be applied because ${metricName} on ${targetName} ${detail}. ${nextStep}`;
}
