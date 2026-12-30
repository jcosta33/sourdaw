import { trackStore } from '#/modules/Arrangement/stores';

import { type MeasuredPreview } from '../../models/MeasuredPreview';
import { type MetricGoalEvaluation, type MetricGoalProof } from '../../models/MetricGoalAdmission';
import { describeMetricGoalFailure } from '../describeMetricGoalFailure';
import { describeRecipeHoldFailure, type HoldViolation } from '../describeRecipeHoldFailure';
import { type MetricGoal, type MetricGoalState } from '../metricGoalContractTypes';
import { movedWithin } from '../movedWithin';
import { objectiveMetricProjection } from '../objectiveMetricProjection';
import { describePerceptualConstraintFailure } from '../perceptualConstraints/describePerceptualConstraintFailure';
import { readGoalPrefix } from '../readGoalPrefix';

type Binding = NonNullable<MetricGoalState['binding']>;
type Failure = NonNullable<MetricGoalEvaluation['failure']>;
type Refusal = { failure: Failure; reason: string };
type Criterion = MetricGoalEvaluation['criteria'][number];
type ObservationContext = { state: MetricGoalState; binding: Binding };
type Figure = { value: number; unit: string };
type ObservableMetric = Pick<MetricGoal, 'band'> & {
    metricId: NonNullable<MetricGoal['metricId']>;
    range: NonNullable<MetricGoal['range']>;
};

function scopeContains(
    preview: MeasuredPreview,
    id: string,
    kind: MeasuredPreview['targets'][number]['targetKind']
): boolean {
    if (preview.scope.kind === 'master' || preview.scope.kind === 'project') {
        return id === 'master' && kind === 'master' && preview.targets.length === 1;
    }
    const scope = preview.scope;
    if (scope.kind !== 'tracks' && scope.kind !== 'buses') {
        return false;
    }
    return (
        scope.ids.includes(id) &&
        scope.ids.length === preview.targets.length &&
        preview.targets.every(
            (target) =>
                scope.kind === (target.targetKind === 'track' ? 'tracks' : 'buses') &&
                scope.ids.includes(target.targetId)
        )
    );
}

function compatibleProofTarget(
    preview: MeasuredPreview,
    provenance: NonNullable<MeasuredPreview['provenance']>,
    targetId: string
) {
    const target = preview.targets.find((entry) => entry.targetId === targetId);
    const artifacts = provenance.targets.find((entry) => entry.targetId === targetId);
    if (
        target === undefined ||
        artifacts === undefined ||
        preview.targets.length !== provenance.targets.length ||
        new Set(preview.targets.map((entry) => entry.targetId)).size !== preview.targets.length ||
        artifacts.baseline.artifact.contentAddress.length === 0 ||
        artifacts.preview.artifact.contentAddress.length === 0
    ) {
        return null;
    }
    const expectedRoute = target.targetKind === 'master' ? 'mixdown' : 'isolated-subgraph';
    if (
        artifacts.baseline.route !== expectedRoute ||
        artifacts.preview.route !== expectedRoute ||
        !scopeContains(preview, targetId, target.targetKind)
    ) {
        return null;
    }
    return target;
}

type ProofFigureInput = {
    proof: MetricGoalProof;
    metric: ObservableMetric;
    targetId: string;
    hash: string;
    side: 'baseline' | 'preview';
    binding: Binding;
};

function proofFigure({ proof, metric, targetId, hash, side, binding }: ProofFigureInput): Figure | null {
    const preview = proof.preview;
    const provenance = preview.provenance;
    if (
        provenance === undefined ||
        proof.receiptDigest.length === 0 ||
        preview.batchContentHash !== hash ||
        preview.revision !== binding.revision ||
        provenance.runId !== binding.runId ||
        provenance.callId.length === 0 ||
        JSON.stringify(preview.range) !== JSON.stringify(metric.range)
    ) {
        return null;
    }
    const target = compatibleProofTarget(preview, provenance, targetId);
    if (target === null) {
        return null;
    }
    return objectiveMetricProjection(metric.metricId, target[side][metric.metricId], metric.band);
}

type ObservationInput = {
    goal: MetricGoal;
    targetId: string;
    hash: string;
    side: 'baseline' | 'preview';
    context: ObservationContext;
};

function observation({ goal, targetId, hash, side, context }: ObservationInput): Figure | null {
    if (goal.metricId === null || goal.range === null) {
        return null;
    }
    const metric = { metricId: goal.metricId, range: goal.range, band: goal.band };
    const figures: Figure[] = [];
    for (const proof of context.state.proofs) {
        const figure = proofFigure({ proof, metric, targetId, hash, side, binding: context.binding });
        if (figure !== null) {
            figures.push(figure);
        }
    }
    if (
        figures.length === 0 ||
        figures.some((figure) => figure.value !== figures[0]?.value || figure.unit !== figures[0]?.unit)
    ) {
        return null;
    }
    return figures[0] ?? null;
}

function directionSatisfied(goal: MetricGoal, before: number, after: number): boolean {
    if (goal.relation === 'increase') {
        return after > before;
    }
    if (goal.relation === 'decrease') {
        return after < before;
    }
    if (goal.relation === 'hold') {
        return movedWithin(before, after, goal.tolerance) && movedWithin(after, before, goal.tolerance);
    }
    if (goal.relation === 'no-increase') {
        return movedWithin(before, after, goal.tolerance);
    }
    if (goal.relation === 'no-decrease') {
        return movedWithin(after, before, goal.tolerance);
    }
    if (goal.relation === 'target') {
        return targetSatisfied(goal, after);
    }
    return false;
}

function targetSatisfied(goal: MetricGoal, after: number): boolean {
    return (
        goal.targetValue !== null &&
        movedWithin(goal.targetValue, after, goal.tolerance) &&
        movedWithin(after, goal.targetValue, goal.tolerance)
    );
}

function referenceSatisfied(goal: MetricGoal, after: number, references: readonly number[]): boolean {
    if (references.length === 0) {
        return false;
    }
    // A subject handed several references clears each of them; the pairing is decided before this.
    if (goal.relation === 'match-current') {
        return references.every(
            (reference) =>
                movedWithin(reference, after, goal.tolerance) && movedWithin(after, reference, goal.tolerance)
        );
    }
    if (goal.relation === 'greater-than-current') {
        return references.every((reference) => after > reference);
    }
    if (goal.relation === 'less-than-current') {
        return references.every((reference) => after < reference);
    }
    return false;
}

function satisfies(goal: MetricGoal, before: number, after: number, references: readonly number[]): boolean {
    return directionSatisfied(goal, before, after) || referenceSatisfied(goal, after, references);
}

function goalReferences(
    goal: MetricGoal,
    context: ObservationContext
): { reference: number[]; failure: Failure | null } {
    const reference: number[] = [];
    let failure: Failure | null = null;
    for (const id of goal.referenceTargetIds) {
        const figure = observation({
            goal,
            targetId: id,
            hash: context.binding.contentHash,
            side: 'preview',
            context,
        });
        if (figure === null) {
            failure = 'incomparable';
            break;
        }
        reference.push(figure.value);
    }
    if (
        goal.relation === 'match-current' &&
        goal.referenceTargetIds.length > 0 &&
        goal.referenceTargetIds.length !== 1 &&
        goal.referenceTargetIds.length !== goal.targetIds.length
    ) {
        failure = 'incomparable';
    }
    return { reference, failure };
}

/**
 * The reference figures one target is held to. A match pairs by index (one reference serves every subject).
 * An ordering does too when subjects and references are equal in number, as on main; one reference serves
 * every subject; otherwise each subject clears every reference ("brighter than the guitars").
 */
function referencesFor(goal: MetricGoal, reference: number[], index: number): number[] {
    const pairs = reference.length === goal.targetIds.length;
    if (goal.relation !== 'match-current' && !pairs) {
        return reference;
    }
    const paired = reference.length === 1 ? reference[0] : reference[index];
    return paired === undefined ? [] : [paired];
}

function targetComparison(
    goal: MetricGoal,
    id: string,
    prefix: Binding['prefixes'][number],
    context: ObservationContext
) {
    const initial = observation({ goal, targetId: id, hash: prefix.after, side: 'baseline', context });
    const before =
        prefix.before === null
            ? initial
            : observation({ goal, targetId: id, hash: prefix.before, side: 'preview', context });
    const after = observation({ goal, targetId: id, hash: prefix.after, side: 'preview', context });
    const final = observation({
        goal,
        targetId: id,
        hash: context.binding.contentHash,
        side: 'preview',
        context,
    });
    if (
        initial === null ||
        before === null ||
        after === null ||
        final === null ||
        before.unit !== after.unit ||
        after.unit !== final.unit
    ) {
        return null;
    }
    return { initial, before, after, final };
}

type CriterionTargetsInput = {
    goal: MetricGoal;
    prefix: Binding['prefixes'][number];
    context: ObservationContext;
    reference: number[];
    initialFailure: Failure | null;
};

function criterionTargets({
    goal,
    prefix,
    context,
    reference,
    initialFailure,
}: CriterionTargetsInput) {
    const baseline: number[] = [];
    const observed: number[] = [];
    const initialFigures: number[] = [];
    let unmet: Criterion['unmet'] = null;
    let unit: string | null = null;
    let failure = initialFailure;
    let violation: HoldViolation | null = null;
    for (const [index, id] of goal.targetIds.entries()) {
        const figures = targetComparison(goal, id, prefix, context);
        if (figures === null) {
            failure = 'incomparable';
            break;
        }
        const { initial, before, after, final } = figures;
        baseline.push(before.value);
        observed.push(final.value);
        initialFigures.push(initial.value);
        unit = final.unit;
        const referenceValues = referencesFor(goal, reference, index);
        if (failure === null && !satisfies(goal, before.value, after.value, referenceValues)) {
            failure = 'out-of-tolerance';
            violation = { targetId: id, from: before.value, to: after.value };
            unmet = { scope: 'step', from: before.value, to: after.value };
        }
        if (failure === null && !satisfies(goal, initial.value, final.value, referenceValues)) {
            failure = 'out-of-tolerance';
            violation = { targetId: id, from: initial.value, to: final.value };
            unmet = { scope: 'batch', from: initial.value, to: final.value };
        }
    }
    return {
        baseline,
        observed,
        initial: initialFigures,
        final: [...observed],
        reference,
        unit,
        failure,
        violation,
        unmet,
    };
}

type CriterionFigures = ReturnType<typeof criterionTargets>;

const UNEVALUATED_FIGURES: CriterionFigures = {
    baseline: [],
    observed: [],
    initial: [],
    final: [],
    reference: [],
    unit: null,
    failure: null,
    violation: null,
    unmet: null,
};

function readCriterionOutcome(failure: Failure | null): Criterion['outcome'] {
    if (failure === null) {
        return 'met';
    }
    return failure === 'out-of-tolerance' ? 'not-met' : 'not-evaluated';
}

function readCriterionFigures(goal: MetricGoal, context: ObservationContext): CriterionFigures {
    if (goal.metricId === null || goal.relation === 'unsupported' || goal.range === null) {
        return { ...UNEVALUATED_FIGURES, failure: 'incomparable' };
    }
    const prefix = readGoalPrefix(goal, context.binding);
    if (prefix === undefined) {
        return { ...UNEVALUATED_FIGURES, failure: 'missing' };
    }
    const { reference, failure } = goalReferences(goal, context);
    return criterionTargets({ goal, prefix, context, reference, initialFailure: failure });
}

function evaluateCriterion(
    goal: MetricGoal,
    context: ObservationContext
): { criterion: Criterion; failure: Failure | null; violation: HoldViolation | null } {
    const { failure, violation, ...figures } = readCriterionFigures(goal, context);
    return {
        criterion: {
            ...goal,
            ...figures,
            outcome: readCriterionOutcome(failure),
            status: failure === null ? 'verified' : 'blocked',
        },
        failure,
        violation,
    };
}

function nameTarget(targetId: string): string {
    if (targetId === 'master') {
        return 'the master output';
    }
    return `“${trackStore.value?.tracks.find((track) => track.id === targetId)?.name ?? targetId}”`;
}

/** A constraint failure names its clause and violating metric, because that refusal is what the user sees. */
function criterionFailureReason(result: {
    criterion: Criterion;
    failure: Failure;
    violation: HoldViolation | null;
}): string {
    if (result.criterion.source.kind === 'constraint') {
        return describePerceptualConstraintFailure(result.criterion, result.failure, nameTarget);
    }
    if (
        result.criterion.source.kind === 'recipe' &&
        result.criterion.relation === 'hold' &&
        result.failure === 'out-of-tolerance' &&
        result.violation !== null
    ) {
        return describeRecipeHoldFailure(result.criterion, result.violation, nameTarget);
    }
    if (result.failure === 'out-of-tolerance') {
        return describeMetricGoalFailure(result.criterion, result.violation, nameTarget);
    }
    return 'Compatible actual baseline and preview measurements are missing for the frozen subjects, range or logical step.';
}

/** Every criterion is read, so a blocked batch's card shows each one's own figures; the first to fail names the refusal. */
export function evaluateMetricGoalCriteria(
    goals: MetricGoal[],
    state: MetricGoalState,
    binding: Binding
): { criteria: Criterion[]; refusal: Refusal | null } {
    let refusal: Refusal | null = null;
    const criteria = goals.map((goal) => {
        const { criterion, failure, violation } = evaluateCriterion(goal, { state, binding });
        if (failure !== null && refusal === null) {
            refusal = { failure, reason: criterionFailureReason({ criterion, failure, violation }) };
        }
        return criterion;
    });
    return { criteria, refusal };
}
