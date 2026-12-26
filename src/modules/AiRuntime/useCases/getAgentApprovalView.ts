import { trackStore } from '#/modules/Arrangement/stores';
import { getMixRecipeCatalog } from '#/modules/Arrangement/useCases';
import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';

import { type ChatActionConfirmationStatus } from '../models/Chat';
import { type MetricGoalEvaluation } from '../models/MetricGoalAdmission';
import {
    type PendingAppActionConfirmation,
    getPendingActionConfirmation,
} from '../stores/pendingActionConfirmationStore';
import { diffProposalCommands } from '../transformers/diffProposalCommands';

import { approvedProjectRevision } from './approvedProjectRevision';
import { evaluateMetricGoalAdmission } from './evaluateMetricGoalAdmission';
import { getProviderRouteView } from './getProviderRouteView';
import { metricGoalStateCodec } from './metricGoalStateCodec';
import { OBJECTIVE_METRIC_LABELS, OBJECTIVE_METRIC_UNITS } from './objectiveMetricProjection';
import { proposalCommandShape } from './proposalShape/proposalCommandShape';
import { readConfirmationAdoptedRecipes } from './readConfirmationAdoptedRecipes';
import { readRetiredRuntimeActionRefusal } from './readRetiredRuntimeActionRefusal';
import { readVibeBatchSkipAvailability } from './readVibeBatchSkipAvailability';
import { readVibeBriefReadingAvailability } from './readVibeBriefReadingAvailability';
import { validateAgentRiskApproval } from './validateAgentRiskApproval';
import { describeBriefReadingPlan } from './vibeRun/describeBriefReadingPlan';
import { describeRecipeValueSource } from './vibeRun/describeRecipeValueSource';

type ApprovalSnapshot = PendingAppActionConfirmation['approvalSnapshot'];
type SemanticDiff = NonNullable<ApprovalSnapshot['semanticDiff']>;
type SemanticIntentGroup = SemanticDiff['intentGroups'][number];
type SemanticDestructiveChange = SemanticDiff['destructiveChanges'][number];
type ProviderRouteView = NonNullable<ReturnType<typeof getProviderRouteView>>;

type ApprovalDestructiveChange = {
    classification: SemanticDestructiveChange['classification'];
    consequence: string;
    recovery: SemanticDestructiveChange['recovery'];
    objectIds: readonly string[];
};

type ApprovalIntentGroup = {
    id: string;
    summary: string;
    commandIds: readonly string[];
    affectedTrackIds: readonly string[];
    affectedTimeRanges: SemanticIntentGroup['affectedTimeRanges'];
    estimatedAudioImpact: SemanticIntentGroup['estimatedAudioImpact'];
    warnings: readonly string[];
    dependsOnGroupIds: readonly string[];
    destructiveChanges: readonly ApprovalDestructiveChange[];
};

type AdoptedRecipe = NonNullable<ApprovalSnapshot['adoptedRecipes']>[number];

/**
 * A recipe the batch adopted, with the name of the track it was expanded onto, or `null` once that
 * track is gone, and on a vibe-run batch the words saying where its values came from (`null` elsewhere).
 */
type ApprovalRecipe = AdoptedRecipe & { targetName: string | null; valueSourceLabel: string | null };

type MeasuredPreviewEvidence = NonNullable<ApprovalSnapshot['measuredPreview']>;
type MeasuredTarget = MeasuredPreviewEvidence['targets'][number];
type MeasuredEntry = NonNullable<MeasuredTarget['baseline'][string]>;

/** A scalar figure with its unit, or `null` when the side could not measure it or it is not one number. */
type ApprovalMeasuredFigure = { value: number; unit: string } | null;

/** One metric of a measured preview: its figure before and after, and the signed change or why there is none. */
type ApprovalMeasuredMetric = {
    metricId: string;
    baseline: ApprovalMeasuredFigure;
    preview: ApprovalMeasuredFigure;
    delta: { value: number; unit: string } | null;
    incomparableReason: string | null;
};

type ApprovalMeasuredTarget = {
    targetId: string;
    targetKind: MeasuredTarget['targetKind'];
    /** The track or bus name, or `null` for the master mix and for a target no longer in the project. */
    targetName: string | null;
    metrics: readonly ApprovalMeasuredMetric[];
};

type ApprovalMeasuredPreview = {
    scope: MeasuredPreviewEvidence['scope'];
    range: MeasuredPreviewEvidence['range'];
    targets: readonly ApprovalMeasuredTarget[];
};

/** One payload field a command of the previous proposal set to a different value, both rendered. */
type ApprovalChangedField = { field: string; previous: string | null; next: string | null };

/** One command that differs from the proposal this one replaced, under the label each proposal gave it. */
type ApprovalProposalChange =
    | { kind: 'added'; actionType: string; label: string }
    | { kind: 'removed'; actionType: string; label: string }
    | { kind: 'changed'; actionType: string; label: string; fields: readonly ApprovalChangedField[] };

/** What this proposal changes against the one it replaced; commands left as they were are only counted. */
type ApprovalPreviousProposalDiff = {
    previousConfirmationId: string;
    changes: readonly ApprovalProposalChange[];
    unchangedCount: number;
};

/**
 * `currentRevision` is the revision the proposal was checked at: while the live project still holds
 * the approved content (a save or a command checkpoint aside) that is the approved revision, exactly
 * as Confirm validates it; otherwise the live one.
 */
type ApprovalFreshness =
    | { status: 'current'; currentRevision: string | null }
    | { status: 'stale'; reason: string; currentRevision: string | null }
    | { status: 'mismatched'; reason: string; currentRevision: string | null }
    | { status: 'settled'; currentRevision: string | null };

export type AgentApprovalView = {
    canConfirm: boolean;
    metricGoals: Omit<MetricGoalEvaluation, 'criteria'> & {
        criteria: ReadonlyArray<MetricGoalEvaluation['criteria'][number] & { criterionText: string }>;
    };
    confirmationId: string;
    runId: string;
    status: ChatActionConfirmationStatus;
    error: string | null;
    prompt: string;
    /** Which of the run's successive batches this proposal is, or `null` when the request fits one batch. */
    batchPosition: { index: number; total: number } | null;
    actionLabels: readonly string[];
    supersedes: string | null;
    supersededBy: string | null;
    /** The per-command diff against the proposal this one replaced, or `null` when it replaced none still held. */
    previousProposalDiff: ApprovalPreviousProposalDiff | null;
    scope: {
        targetIds: readonly string[];
        targetRanges: ReadonlyArray<{ startBeat: number; endBeat: number }>;
        protectedTargetIds: readonly string[];
        protectedRanges: ReadonlyArray<{ startBeat: number; endBeat: number }>;
    };
    risk: {
        level: NonNullable<ApprovalSnapshot['agentApproval']>['policy']['risk'];
        decision: NonNullable<ApprovalSnapshot['agentApproval']>['policy']['decision'];
        reasons: readonly string[];
        requiredTrustMode: NonNullable<ApprovalSnapshot['agentApproval']>['policy']['requiredTrustMode'];
    } | null;
    /** The recipes the proposal adopted, in adoption order; empty when no recipe built any of it. */
    recipes: readonly ApprovalRecipe[];
    /** The isolated preview this exact batch was rendered and measured as, or `null` when it was not. */
    measuredPreview: ApprovalMeasuredPreview | null;
    intentGroups: readonly ApprovalIntentGroup[];
    destructiveChanges: ReadonlyArray<ApprovalDestructiveChange & { groupId: string }>;
    audioImpact: SemanticDiff['estimatedAudioImpact'];
    warnings: readonly string[];
    partialAcceptance: { available: boolean; reason: string | null };
    baseRevision: string;
    freshness: ApprovalFreshness;
    rePreview: { available: boolean; reason: string | null };
    /** Whether this card may be skipped while its run goes on: only a pending vibe-run batch after the brief. */
    skip: { available: boolean; reason: string | null };
    /** The readings an ambiguous brief card lets the user choose between; empty on every other card and once none can be chosen. */
    readings: readonly { id: string; name: string; descriptors: readonly string[]; planLines: readonly string[] }[];
    consequences: NonNullable<ApprovalSnapshot['agentApproval']>['consequences'] | null;
    budgets: NonNullable<ApprovalSnapshot['commandBatch']>['authority']['budgets'] | null;
    cost: ProviderRouteView['cost'];
    dataDisclosure: ProviderRouteView['dataDisclosure'];
    actor: { localActorId: string } | null;
    /** Confirmations never expire on a clock; they die with the revision they were bound to. */
    expiry: { kind: 'revision-bound'; revision: string };
    createdAt: number;
    resolvedAt: number | null;
};

type GetAgentApprovalViewInput = {
    confirmationId: string;
};

const NO_SEMANTIC_PREVIEW_REASON = 'No semantic preview is available for this proposal.';
const UNREADABLE_METRIC_GOAL_STATE_REASON = 'The persisted metric goal verification record is unreadable.';
const EMPTY_SCOPE: AgentApprovalView['scope'] = {
    targetIds: [],
    targetRanges: [],
    protectedTargetIds: [],
    protectedRanges: [],
};

function failureReason(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function toApprovalDestructiveChange(change: SemanticDestructiveChange): ApprovalDestructiveChange {
    return {
        classification: change.classification,
        consequence: change.consequence,
        recovery: change.recovery,
        objectIds: change.objectIds,
    };
}

function readRetiredApprovalActionRefusal(confirmation: PendingAppActionConfirmation): string | null {
    return readRetiredRuntimeActionRefusal({
        actions: confirmation.actions,
        approvalActions: confirmation.approvalSnapshot.actions,
        commandBatch: confirmation.approvalSnapshot.commandBatch,
    });
}

function getFreshness(confirmation: PendingAppActionConfirmation): ApprovalFreshness {
    const { agentApproval, commandBatch } = confirmation.approvalSnapshot;
    let currentRevision: string;
    try {
        currentRevision = captureProjectRevision();
    } catch (error) {
        return { status: 'mismatched', reason: failureReason(error), currentRevision: null };
    }
    if (confirmation.status === 'invalidated') {
        return {
            status: 'stale',
            reason: confirmation.error ?? 'The proposal was invalidated.',
            currentRevision,
        };
    }
    if (confirmation.status !== 'proposed' || !commandBatch || !agentApproval) {
        return { status: 'settled', currentRevision };
    }
    const retiredActionRefusal = readRetiredApprovalActionRefusal(confirmation);
    if (retiredActionRefusal !== null) {
        return { status: 'mismatched', reason: retiredActionRefusal, currentRevision };
    }
    return readValidatedFreshness(confirmation, commandBatch, agentApproval);
}

function readDecodedMetricGoalState(raw: string | null | undefined) {
    const decoded = metricGoalStateCodec(raw);
    const corrupt = typeof raw === 'string' && raw.length > 0 && decoded === null;
    return { decoded, corrupt };
}

function evaluateApprovalMetricGoals(
    raw: string | null | undefined,
    commandBatch: ApprovalSnapshot['commandBatch'],
    currentRevision: string | undefined
): MetricGoalEvaluation {
    const { decoded, corrupt } = readDecodedMetricGoalState(raw);
    if (corrupt) {
        return {
            status: 'blocked',
            failure: 'missing',
            reason: UNREADABLE_METRIC_GOAL_STATE_REASON,
            criteria: [],
        };
    }
    if (commandBatch === undefined) {
        return {
            status: 'blocked',
            failure: 'missing',
            reason: 'This proposal has no command batch to verify.',
            criteria: [],
        };
    }
    return evaluateMetricGoalAdmission({
        state: decoded,
        commandBatch,
        currentRevision,
    });
}

function readValidatedFreshness(
    confirmation: PendingAppActionConfirmation,
    commandBatch: NonNullable<ApprovalSnapshot['commandBatch']>,
    agentApproval: NonNullable<ApprovalSnapshot['agentApproval']>
): ApprovalFreshness {
    try {
        // Confirm validates against the same revision, so the card never disables a Confirm the
        // route would run, nor offers one it would refuse.
        const checkedRevision = approvedProjectRevision.readValidationRevision(agentApproval.sourceRevision);
        const validation = validateAgentRiskApproval({
            approval: agentApproval,
            commandBatch,
            currentRevision: checkedRevision,
        });
        const { decoded, corrupt } = readDecodedMetricGoalState(confirmation.approvalSnapshot.metricGoalState);
        let metric: MetricGoalEvaluation;
        if (corrupt) {
            metric = {
                status: 'blocked',
                failure: 'missing',
                reason: UNREADABLE_METRIC_GOAL_STATE_REASON,
                criteria: [],
            };
        } else {
            metric = evaluateMetricGoalAdmission({
                state: decoded,
                commandBatch,
                currentRevision: checkedRevision,
            });
        }
        if (
            validation.status === 'valid' ||
            (!validation.stale && metric.status === 'blocked' && validation.reason === metric.reason)
        ) {
            return { status: 'current', currentRevision: checkedRevision };
        }
        return {
            status: validation.stale ? 'stale' : 'mismatched',
            reason: validation.reason,
            currentRevision: checkedRevision,
        };
    } catch (error) {
        return { status: 'mismatched', reason: failureReason(error), currentRevision: null };
    }
}

/** Re-proposal replaces a live proposal, so a settled or already replaced one says which it is. */
function rePreviewRefusalReason(confirmation: PendingAppActionConfirmation): string {
    const status = `The proposal is already ${confirmation.status}`;
    return confirmation.supersededBy === null ? `${status}.` : `${status} and a newer proposal replaced it.`;
}

function getRePreviewAvailability(
    confirmation: PendingAppActionConfirmation,
    freshness: ApprovalFreshness
): { available: boolean; reason: string | null } {
    if (confirmation.status !== 'proposed' || confirmation.supersededBy !== null) {
        return { available: false, reason: rePreviewRefusalReason(confirmation) };
    }
    const retiredActionRefusal = readRetiredApprovalActionRefusal(confirmation);
    if (retiredActionRefusal !== null) {
        return { available: false, reason: retiredActionRefusal };
    }
    if (!confirmation.approvalSnapshot.commandBatch) {
        return { available: false, reason: 'The confirmation has no approved command batch to re-preview.' };
    }
    const batch = confirmation.approvalSnapshot.commandBatch;
    const { decoded, corrupt } = readDecodedMetricGoalState(confirmation.approvalSnapshot.metricGoalState);
    if (corrupt) {
        return { available: false, reason: UNREADABLE_METRIC_GOAL_STATE_REASON };
    }
    const metric = evaluateMetricGoalAdmission({
        state: decoded,
        commandBatch: batch,
    });
    if (freshness.status !== 'stale' && freshness.status !== 'mismatched' && metric.status !== 'blocked') {
        return { available: false, reason: 'The proposal still matches the current project.' };
    }
    return { available: true, reason: null };
}

function toApprovalIntentGroup(group: SemanticIntentGroup): ApprovalIntentGroup {
    return {
        id: group.id,
        summary: group.summary,
        commandIds: group.commandIds,
        affectedTrackIds: group.affectedTrackIds,
        affectedTimeRanges: group.affectedTimeRanges,
        estimatedAudioImpact: group.estimatedAudioImpact,
        warnings: group.warnings,
        dependsOnGroupIds: group.dependsOnGroupIds,
        destructiveChanges: group.destructiveChanges.map(toApprovalDestructiveChange),
    };
}

/** What the diff says about the batch, or an explicit absence when nothing previewed it. */
function projectSemanticDiff(semanticDiff: SemanticDiff | undefined) {
    if (!semanticDiff) {
        return {
            intentGroups: [],
            destructiveChanges: [],
            audioImpact: { level: 'none' as const, summary: NO_SEMANTIC_PREVIEW_REASON },
            warnings: [],
            partialAcceptance: { available: false, reason: NO_SEMANTIC_PREVIEW_REASON },
        };
    }
    return {
        intentGroups: semanticDiff.intentGroups.map(toApprovalIntentGroup),
        destructiveChanges: semanticDiff.destructiveChanges.map((change) => ({
            ...toApprovalDestructiveChange(change),
            groupId: change.groupId,
        })),
        audioImpact: semanticDiff.estimatedAudioImpact,
        warnings: semanticDiff.warnings,
        partialAcceptance: semanticDiff.partialAcceptance,
    };
}

function projectRecipes(adoptedRecipes: ApprovalSnapshot['adoptedRecipes']): AgentApprovalView['recipes'] {
    const tracks = trackStore.value?.tracks ?? [];
    return (adoptedRecipes ?? []).map((recipe) => ({
        ...recipe,
        targetName: tracks.find((track) => track.id === recipe.targetId)?.name ?? null,
        valueSourceLabel: describeRecipeValueSource(recipe),
    }));
}

function measuredFigure(entry: MeasuredEntry | undefined): ApprovalMeasuredFigure {
    if (entry?.status !== 'measured' || typeof entry.value !== 'number') {
        return null;
    }
    return { value: entry.value, unit: entry.unit };
}

function projectMeasuredTarget(
    target: MeasuredTarget,
    tracks: readonly { id: string; name: string }[]
): ApprovalMeasuredTarget {
    const metrics = Object.entries(target.deltas).flatMap(([metricId, delta]) => {
        if (delta === undefined) {
            return [];
        }
        return [
            {
                metricId,
                baseline: measuredFigure(target.baseline[metricId]),
                preview: measuredFigure(target.preview[metricId]),
                delta: delta.status === 'compared' ? { value: delta.delta, unit: delta.unit } : null,
                incomparableReason: delta.status === 'incomparable' ? delta.reason : null,
            },
        ];
    });
    return {
        targetId: target.targetId,
        targetKind: target.targetKind,
        targetName: tracks.find((track) => track.id === target.targetId)?.name ?? null,
        metrics,
    };
}

/** The figures of a preview measured at the revision this confirmation's batch is anchored to; none otherwise. */
function projectMeasuredPreview(
    measuredPreview: ApprovalSnapshot['measuredPreview'],
    projectRevision: string
): ApprovalMeasuredPreview | null {
    if (measuredPreview === undefined || measuredPreview.revision !== projectRevision) {
        return null;
    }
    const tracks = trackStore.value?.tracks ?? [];
    return {
        scope: measuredPreview.scope,
        range: measuredPreview.range,
        targets: measuredPreview.targets.map((target) => projectMeasuredTarget(target, tracks)),
    };
}

/**
 * What this proposal changes against the one it replaced, while the store still holds that one.
 * Each side is read from its own approval snapshot, so the diff compares the two batches exactly as
 * each was put to the user.
 */
function projectPreviousProposalDiff(
    confirmation: PendingAppActionConfirmation
): AgentApprovalView['previousProposalDiff'] {
    if (confirmation.supersedes === null) {
        return null;
    }
    const previous = getPendingActionConfirmation(confirmation.supersedes);
    if (previous === null) {
        return null;
    }
    return {
        previousConfirmationId: previous.id,
        ...diffProposalCommands(
            previous.approvalSnapshot,
            confirmation.approvalSnapshot,
            proposalCommandShape.identity
        ),
    };
}

function projectRisk(agentApproval: ApprovalSnapshot['agentApproval']): AgentApprovalView['risk'] {
    if (!agentApproval) {
        return null;
    }
    return {
        level: agentApproval.policy.risk,
        decision: agentApproval.policy.decision,
        reasons: agentApproval.policy.reasons,
        requiredTrustMode: agentApproval.policy.requiredTrustMode,
    };
}

type MetricGoalCriterion = MetricGoalEvaluation['criteria'][number];

function readCriterionUnit(criterion: MetricGoalCriterion): string {
    // Before a preview measures it, a criterion's unit is still its metric's own.
    const unit =
        criterion.unit ?? Object.entries(OBJECTIVE_METRIC_UNITS).find(([id]) => id === criterion.metricId)?.[1] ?? '';
    return unit === 'hertz' ? 'Hz' : unit;
}

function describeCriterionTolerance(criterion: MetricGoalCriterion, unit: string): string {
    if (criterion.relation === 'match-current') {
        return ` within ${String(criterion.tolerance)} LU (application objective policy)`;
    }
    if (criterion.tolerance <= 0) {
        return '';
    }
    if (criterion.relation === 'hold') {
        return ` within ${String(criterion.tolerance)} ${unit}`;
    }
    if (criterion.relation === 'no-increase' || criterion.relation === 'no-decrease') {
        return ` by more than ${String(criterion.tolerance)} ${unit}`;
    }
    return '';
}

function projectMetricGoals(metricEvaluation: MetricGoalEvaluation): AgentApprovalView['metricGoals'] {
    const metricRecipeCatalog = getMixRecipeCatalog();
    const metricGoals: AgentApprovalView['metricGoals'] = {
        ...metricEvaluation,
        criteria: metricEvaluation.criteria.map((criterion) => {
            const names = (ids: readonly string[]) =>
                ids
                    .map((id) => {
                        if (id === 'master') {
                            return 'Master output';
                        }
                        return trackStore.value?.tracks.find((track) => track.id === id)?.name ?? id;
                    })
                    .map((name) => `“${name}”`)
                    .join(', ');
            const unit = readCriterionUnit(criterion);
            const range =
                criterion.range === null
                    ? 'range unavailable'
                    : `beats ${String(criterion.range.startBeat)}–${String(criterion.range.endBeat)}`;
            let source = 'Objective criterion';
            if (criterion.source.kind === 'recipe') {
                const recipeId = criterion.source.recipeId;
                const recipe = metricRecipeCatalog.recipes.find((entry) => entry.id === recipeId);
                source = recipe === undefined ? 'Authored mixing recipe' : `Recipe “${recipe.title}”`;
            }
            if (criterion.source.kind === 'policy') {
                source = 'Preview comparison';
            }
            if (criterion.source.kind === 'request-number') {
                source = 'Requested target';
            }
            if (criterion.source.kind === 'constraint') {
                source = `Constraint “${criterion.source.clause}”`;
            }
            const metric =
                Object.entries(OBJECTIVE_METRIC_LABELS).find(([id]) => id === criterion.metricId)?.[1] ??
                'unsupported metric';
            const relations: Readonly<Record<typeof criterion.relation, string>> = {
                increase: 'must increase',
                decrease: 'must decrease',
                hold: 'must stay equal',
                'no-increase': 'must not rise',
                'no-decrease': 'must not fall',
                'match-current': 'must match the current reference preview',
                'greater-than-current': 'must exceed the current reference preview',
                'less-than-current': 'must be below the current reference preview',
                target: `must reach ${criterion.targetValue === null ? 'an unavailable target' : String(criterion.targetValue)} ${unit}`,
                unsupported: 'cannot be verified with the available measurements',
            };
            let reference = '';
            if (criterion.referenceTargetIds.length > 0) {
                reference = `; reference ${names(criterion.referenceTargetIds)} in this preview: ${criterion.reference.map(String).join(', ') || 'unavailable'} ${unit}`;
            }
            const tolerance = describeCriterionTolerance(criterion, unit);
            // A clause no measurement verifies has no metric, subject or figures to state, only its words.
            if (criterion.source.kind === 'constraint' && criterion.source.constraintId === 'unsupported') {
                return {
                    ...criterion,
                    criterionText: `${source}: nothing the application measures shows that it holds, so this batch cannot be approved as verified.`,
                };
            }
            return {
                ...criterion,
                criterionText: `${source}: ${metric}${criterion.band === null ? '' : ` (${criterion.band} band)`} on ${names(criterion.targetIds)}, ${range}, ${relations[criterion.relation]}${tolerance}. Baseline: ${criterion.baseline.map(String).join(', ') || 'unavailable'} ${unit}; preview: ${criterion.observed.map(String).join(', ') || 'unavailable'} ${unit}${reference}. ${criterion.status}.`,
            };
        }),
    };
    return metricGoals;
}

function canConfirmApproval(
    confirmation: PendingAppActionConfirmation,
    freshness: ApprovalFreshness,
    metricGoals: AgentApprovalView['metricGoals'],
    agentApproval: ApprovalSnapshot['agentApproval']
): boolean {
    return (
        confirmation.status === 'proposed' &&
        freshness.status === 'current' &&
        metricGoals.status !== 'blocked' &&
        agentApproval !== undefined
    );
}

/**
 * Everything a musician needs to judge one pending proposal: what it changes, what it destroys
 * and how recoverable that is, what it is allowed to touch, whether it still matches the project,
 * what it cost and disclosed, and who approved it. Plain data only — no serialized batch text, no
 * provider reasoning, and no callable the caller could execute the proposal through.
 */
export function getAgentApprovalView(input: GetAgentApprovalViewInput): AgentApprovalView | null {
    const confirmation = getPendingActionConfirmation(input.confirmationId);
    if (!confirmation) {
        return null;
    }
    const { agentApproval, batchPosition, commandBatch, measuredPreview, semanticDiff } = confirmation.approvalSnapshot;
    const freshness = getFreshness(confirmation);
    const routeView = getProviderRouteView({ runId: confirmation.runId });
    const recipes = readConfirmationAdoptedRecipes(confirmation);
    const metricEvaluation = evaluateApprovalMetricGoals(
        confirmation.approvalSnapshot.metricGoalState,
        commandBatch,
        freshness.currentRevision ?? undefined
    );
    const metricGoals = projectMetricGoals(metricEvaluation);
    return {
        canConfirm: canConfirmApproval(confirmation, freshness, metricGoals, agentApproval),
        metricGoals,
        confirmationId: confirmation.id,
        runId: confirmation.runId,
        status: confirmation.status,
        error: confirmation.error,
        prompt: confirmation.prompt,
        batchPosition: batchPosition ?? null,
        actionLabels: confirmation.actionLabels,
        supersedes: confirmation.supersedes,
        supersededBy: confirmation.supersededBy,
        previousProposalDiff: projectPreviousProposalDiff(confirmation),
        scope: commandBatch ? commandBatch.authority.scope : EMPTY_SCOPE,
        risk: projectRisk(agentApproval),
        recipes: projectRecipes(recipes),
        measuredPreview: projectMeasuredPreview(measuredPreview, confirmation.projectRevision),
        ...projectSemanticDiff(semanticDiff),
        baseRevision: confirmation.projectRevision,
        freshness,
        rePreview: getRePreviewAvailability(confirmation, freshness),
        skip: readVibeBatchSkipAvailability(confirmation),
        readings: readVibeBriefReadingAvailability(confirmation).readings.map((reading) => ({
            id: reading.id,
            name: reading.name,
            descriptors: reading.descriptors,
            planLines: describeBriefReadingPlan(reading.plan),
        })),
        consequences: agentApproval?.consequences ?? null,
        budgets: commandBatch?.authority.budgets ?? null,
        cost: routeView?.cost ?? [],
        dataDisclosure: routeView?.dataDisclosure ?? null,
        actor: agentApproval ? { localActorId: agentApproval.localActorId } : null,
        expiry: { kind: 'revision-bound', revision: confirmation.projectRevision },
        createdAt: confirmation.createdAt,
        resolvedAt: confirmation.resolvedAt,
    };
}
