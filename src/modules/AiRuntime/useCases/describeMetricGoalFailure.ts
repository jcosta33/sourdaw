import { getMixRecipeCatalog } from '#/modules/Arrangement/useCases';

import { type MetricGoalEvaluation } from '../models/MetricGoalAdmission';

import { type HoldViolation } from './describeRecipeHoldFailure';
import { type ObjectiveMetricId } from './metricGoalContractTypes';
import { movedWithin } from './movedWithin';
import {
    OBJECTIVE_METRIC_CHANGE_UNITS,
    OBJECTIVE_METRIC_LABELS,
    OBJECTIVE_METRIC_UNITS,
} from './objectiveMetricProjection';
import { readVerdictFigures } from './readVerdictFigures';
import { withVibeUnit } from './vibeRun/withVibeUnit';

type Criterion = MetricGoalEvaluation['criteria'][number];

type FormatInput = {
    criterion: Criterion;
    violation: HoldViolation;
    valueUnit: string | null;
    changeUnit: string | null;
    nameOf: (targetId: string) => string;
};

type OutcomeText = { detail: string; nextStep: string };

const GENERIC_NEXT_STEP = 'Nothing in the project was changed. Ask for a stronger change or a different fix instead.';
const COMPARISON_NEXT_STEP =
    'Nothing in the project was changed. Use Re-preview to measure again, or ask for a different adjustment or fix instead.';
const TARGET_NEXT_STEP = 'Nothing in the project was changed. Ask for a different adjustment or value instead.';
const TOLERANCE_NEXT_STEP = 'Nothing in the project was changed. Ask for a gentler change or a different fix instead.';
const MOST_DECIMALS = 17;

function readMetricTableValue(
    table: Readonly<Record<ObjectiveMetricId, string>>,
    metricId: string | null
): string | null {
    return Object.entries(table).find(([id]) => id === metricId)?.[1] ?? null;
}

function formatMetricName(criterion: Criterion): string {
    if (criterion.metricId === null) {
        return 'the measured value';
    }

    if (criterion.metricId === 'frequencyBandEnergy' && criterion.band !== null) {
        return `${criterion.band} band energy`;
    }

    const label = readMetricTableValue(OBJECTIVE_METRIC_LABELS, criterion.metricId) ?? criterion.metricId;

    if (criterion.band === null) {
        return label;
    }

    return `${label} (${criterion.band} band)`;
}

function readValueUnit(criterion: Criterion): string | null {
    return criterion.unit ?? readMetricTableValue(OBJECTIVE_METRIC_UNITS, criterion.metricId);
}

function readChangeUnit(criterion: Criterion): string | null {
    return readMetricTableValue(OBJECTIVE_METRIC_CHANGE_UNITS, criterion.metricId) ?? criterion.unit;
}

function roundDecimal(value: number, digits = 3): number {
    if (!Number.isFinite(value)) {
        return value;
    }

    return Number(value.toFixed(digits));
}

function readComparedFigures(
    actual: number,
    reference: number,
    stillFails: (printedActual: number, printedReference: number) => boolean
): { actual: number; reference: number } {
    if (!Number.isFinite(actual) || !Number.isFinite(reference)) {
        return { actual, reference };
    }

    for (let digits = 3; digits <= MOST_DECIMALS; digits += 1) {
        const printedActual = roundDecimal(actual, digits);
        const printedReference = roundDecimal(reference, digits);

        if (
            stillFails(printedActual, printedReference) &&
            (actual === reference || printedActual !== printedReference)
        ) {
            return { actual: printedActual, reference: printedReference };
        }
    }

    return { actual, reference };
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

    for (let digits = 4; digits <= MOST_DECIMALS; digits += 1) {
        const from = roundDecimal(violation.from, digits);
        const to = roundDecimal(violation.to, digits);

        if (from !== to) {
            return { from, to };
        }
    }

    return { from: violation.from, to: violation.to };
}

function matchesSingleRecipeMetric(
    metrics: readonly { metric: string; band?: string }[],
    criterion: Criterion
): boolean {
    if (metrics.length !== 1) {
        return false;
    }

    const expected = metrics[0];

    return (
        expected !== undefined && criterion.metricId === expected.metric && criterion.band === (expected.band ?? null)
    );
}

function readRemovingRecipeDescriptor(criterion: Criterion): string | null {
    if (criterion.source.kind !== 'recipe') {
        return null;
    }

    if (criterion.relation !== 'decrease' && criterion.relation !== 'increase') {
        return null;
    }

    if (criterion.source.expectationIndex !== 0) {
        return null;
    }

    const recipeId = criterion.source.recipeId;
    const catalog = getMixRecipeCatalog();
    const recipe = catalog.recipes.find((entry) => entry.id === recipeId);

    if (recipe === undefined || recipe.descriptor === null || !matchesSingleRecipeMetric(recipe.metrics, criterion)) {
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

function toleranceVerb(relation: Criterion['relation']): string {
    if (relation === 'no-increase') {
        return 'rose';
    }

    if (relation === 'no-decrease') {
        return 'fell';
    }

    return 'moved';
}

function formatDirectionOutcome(input: FormatInput, relation: 'decrease' | 'increase'): OutcomeText {
    const { from, to } = readDirectionFigures(relation, input.violation, input.criterion.tolerance);
    const expected = relation === 'decrease' ? 'falling' : 'rising';
    const change = directionChangePhrase(relation, from, to, input.valueUnit);

    return { detail: `${change} instead of ${expected}`, nextStep: GENERIC_NEXT_STEP };
}

function comparisonStillFails(
    relation: 'match-current' | 'greater-than-current' | 'less-than-current',
    tolerance: number,
    actual: number,
    reference: number
): boolean {
    if (relation === 'match-current') {
        return !(movedWithin(reference, actual, tolerance) && movedWithin(actual, reference, tolerance));
    }

    if (relation === 'greater-than-current') {
        return !(actual > reference);
    }

    return !(actual < reference);
}

function formatComparisonOutcome(
    input: FormatInput,
    relation: 'match-current' | 'greater-than-current' | 'less-than-current'
): OutcomeText {
    const { criterion, violation, valueUnit, changeUnit, nameOf } = input;
    const index = findReferenceIndex(criterion, violation);
    const referenceValue = index >= 0 ? criterion.reference[index] : undefined;
    const referenceTargetId = index >= 0 ? criterion.referenceTargetIds[index] : undefined;

    let to = roundDecimal(violation.to);
    let refSuffix = '';

    if (referenceValue !== undefined && referenceTargetId !== undefined) {
        const compared = readComparedFigures(violation.to, referenceValue, (actual, reference) =>
            comparisonStillFails(relation, criterion.tolerance, actual, reference)
        );
        const referenceShown = withVibeUnit(String(compared.reference), valueUnit);

        to = compared.actual;
        refSuffix = ` (${referenceShown} on ${nameOf(referenceTargetId)})`;
    }

    const toShown = withVibeUnit(String(to), valueUnit);

    if (relation === 'match-current') {
        const tolShown = withVibeUnit(String(criterion.tolerance), changeUnit);

        return {
            detail: `reached ${toShown}, outside ${tolShown} of the reference${refSuffix}`,
            nextStep: COMPARISON_NEXT_STEP,
        };
    }

    const direction = relation === 'greater-than-current' ? 'above' : 'below';

    return {
        detail: `reached ${toShown}, not ${direction} the reference${refSuffix}`,
        nextStep: COMPARISON_NEXT_STEP,
    };
}

function formatTargetOutcome(input: FormatInput): OutcomeText {
    const { criterion, violation, valueUnit, changeUnit } = input;

    if (criterion.targetValue === null) {
        return { detail: '', nextStep: GENERIC_NEXT_STEP };
    }

    const compared = readComparedFigures(
        violation.to,
        criterion.targetValue,
        (actual, target) =>
            !(movedWithin(target, actual, criterion.tolerance) && movedWithin(actual, target, criterion.tolerance))
    );
    const toShown = withVibeUnit(String(compared.actual), valueUnit);
    const targetShown = withVibeUnit(String(compared.reference), valueUnit);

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

function formatToleranceOutcome(input: FormatInput): OutcomeText {
    const { criterion, violation, valueUnit, changeUnit } = input;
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

function formatOutcome(input: FormatInput): OutcomeText {
    const relation = input.criterion.relation;

    if (relation === 'decrease' || relation === 'increase') {
        return formatDirectionOutcome(input, relation);
    }

    if (relation === 'match-current' || relation === 'greater-than-current' || relation === 'less-than-current') {
        return formatComparisonOutcome(input, relation);
    }

    if (relation === 'target') {
        return formatTargetOutcome(input);
    }

    if (relation === 'hold' || relation === 'no-increase' || relation === 'no-decrease') {
        return formatToleranceOutcome(input);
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

    const { detail, nextStep } = formatOutcome({
        criterion,
        violation,
        valueUnit: readValueUnit(criterion),
        changeUnit: readChangeUnit(criterion),
        nameOf,
    });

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
