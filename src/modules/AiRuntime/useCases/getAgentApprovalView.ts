import { trackStore } from '#/modules/Arrangement/stores';
import { getMixRecipeCatalog } from '#/modules/Arrangement/useCases';
import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';

import { type ChatActionConfirmationStatus } from '../models/Chat';
import { type MetricGoalEvaluation } from '../models/MetricGoalAdmission';
import {
    type PendingAppActionConfirmation,
    getPendingActionConfirmation,
} from '../stores/pendingActionConfirmationStore';

import {
    type ApprovalDestructiveChange,
    type ApprovalIntentGroup,
    type ApprovalMeasuredPreview,
    type ApprovalPreviousProposalDiff,
    type ApprovalRecipe,
    type ApprovalSnapshot,
    type SemanticDiff,
} from './agentApprovalView/contracts';
import { projectAgentApprovalSnapshot } from './agentApprovalView/projectAgentApprovalSnapshot';
import { approvedProjectRevision } from './approvedProjectRevision';
import { evaluateMetricGoalAdmission } from './evaluateMetricGoalAdmission';
import { getProviderRouteView } from './getProviderRouteView';
import { metricGoalStateCodec } from './metricGoalStateCodec';
import { OBJECTIVE_METRIC_LABELS, OBJECTIVE_METRIC_UNITS } from './objectiveMetricProjection';
import { readRetiredRuntimeActionRefusal } from './readRetiredRuntimeActionRefusal';
import { readVibeBatchSkipAvailability } from './readVibeBatchSkipAvailability';
import { readVibeBriefReadingAvailability } from './readVibeBriefReadingAvailability';
import { validateAgentRiskApproval } from './validateAgentRiskApproval';
import { describeBriefReadingPlan } from './vibeRun/describeBriefReadingPlan';

type ProviderRouteView = NonNullable<ReturnType<typeof getProviderRouteView>>;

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
    const { agentApproval, batchPosition, commandBatch } = confirmation.approvalSnapshot;
    const freshness = getFreshness(confirmation);
    const routeView = getProviderRouteView({ runId: confirmation.runId });
    const metricEvaluation = evaluateApprovalMetricGoals(
        confirmation.approvalSnapshot.metricGoalState,
        commandBatch,
        freshness.currentRevision ?? undefined
    );
    const metricGoals = projectMetricGoals(metricEvaluation);
    const snapshot = projectAgentApprovalSnapshot(confirmation);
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
        previousProposalDiff: snapshot.previousProposalDiff,
        scope: commandBatch ? commandBatch.authority.scope : EMPTY_SCOPE,
        risk: snapshot.risk,
        recipes: snapshot.recipes,
        measuredPreview: snapshot.measuredPreview,
        intentGroups: snapshot.intentGroups,
        destructiveChanges: snapshot.destructiveChanges,
        audioImpact: snapshot.audioImpact,
        warnings: snapshot.warnings,
        partialAcceptance: snapshot.partialAcceptance,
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
