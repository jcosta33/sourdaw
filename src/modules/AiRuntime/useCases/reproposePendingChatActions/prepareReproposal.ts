import {
    parseVersionedCommandBatchEnvelope,
    type previewVersionedCommandBatchEnvelope,
    refreshVersionedCommandBatchForApproval,
} from '#/modules/Command/useCases';

import { type SemanticCommandListMatchSelectorRecord } from '../../models/SemanticCommandList';
import {
    type PendingAppActionConfirmation,
    getPendingActionConfirmation,
} from '../../stores/pendingActionConfirmationStore';
import { compileSelectedSubset } from '../agentRequestOrchestration/compileSelectedReproposal';
import { projectPreparedStemSubsetGoalState } from '../agentRequestOrchestration/projectPreparedStemSubsetGoalState';
import { readVibeRunBriefDrift } from '../agentRequestOrchestration/readVibeRunBriefDrift';
import { revalidateApprovedMatchSelectors } from '../agentRequestOrchestration/revalidateApprovedMatchSelectors';
import { selectIncludedReproposalPlan } from '../agentRequestOrchestration/selectIncludedReproposalPlan';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { bindMetricGoalsToBatch } from '../bindMetricGoalsToBatch';
import { compileAgentRiskApproval } from '../compileAgentRiskApproval';
import { getPlannedActionAffectedIds } from '../getPlannedActionAffectedIds';
import { getProjectContext } from '../getProjectContext';
import { metricGoalStateCodec } from '../metricGoalStateCodec';
import { readRetiredRuntimeActionRefusal } from '../readRetiredRuntimeActionRefusal';
import { reproposalSupport } from './reproposalSupport';
import {
    type ReproposePendingChatActionsInput,
    type ReproposePendingChatActionsResult,
} from './types';

type WorkingBatch = NonNullable<PendingAppActionConfirmation['approvalSnapshot']['commandBatch']>;

const { holdsPreparedStemResources, readReproposalMidiRefusal, TERMINAL_RUN_PHASES } = reproposalSupport;

const ALREADY_REPLACED_REASON = 'A newer proposal already replaced this one.';
const MISSING_RUN_REASON = 'The run this proposal belongs to is no longer recorded.';

function failureReason(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function readReproposalBriefRefusal(
    run: NonNullable<ReturnType<typeof agentRunLifecycle.get>>,
    confirmation: PendingAppActionConfirmation
): Extract<ReproposePendingChatActionsResult, { status: 'rejected' }> | null {
    // A later vibe-run batch was planned against one brief; re-proposing it under another would
    // ground a plan the brief no longer states.
    const schedule = run.plan?.batchSchedule;
    if (schedule?.kind === 'vibe-run' && (confirmation.approvalSnapshot.batchPosition?.index ?? 1) > 1) {
        const drift = readVibeRunBriefDrift(schedule, getProjectContext().productionBrief?.revision ?? null);
        if (drift !== null) {
            return { status: 'rejected', reason: `The ${drift}.` };
        }
    }
    return null;
}

/** Only a live proposal on a live run can be replaced; everything else keeps the state it settled into. */
function admitReproposal(
    confirmation: PendingAppActionConfirmation
): Extract<ReproposePendingChatActionsResult, { status: 'not_pending' | 'rejected' }> | null {
    if (confirmation.status !== 'proposed') {
        return { status: 'not_pending', currentStatus: confirmation.status };
    }
    if (confirmation.supersededBy !== null) {
        return { status: 'rejected', reason: ALREADY_REPLACED_REASON };
    }
    const run = agentRunLifecycle.get(confirmation.runId);
    if (!run) {
        return { status: 'rejected', reason: MISSING_RUN_REASON };
    }
    if (TERMINAL_RUN_PHASES.has(run.phase)) {
        return { status: 'rejected', reason: `The run this proposal belongs to is already ${run.phase}.` };
    }
    const briefRefusal = readReproposalBriefRefusal(run, confirmation);
    if (briefRefusal !== null) {
        return briefRefusal;
    }
    const rawMetricGoalState = confirmation.approvalSnapshot.metricGoalState;
    if (
        typeof rawMetricGoalState === 'string' &&
        rawMetricGoalState.length > 0 &&
        metricGoalStateCodec(rawMetricGoalState) === null
    ) {
        return { status: 'rejected', reason: 'The persisted metric goal verification record is unreadable.' };
    }
    return null;
}

/** Rewrites every position to its new index, or returns `null` when any position was dropped. */
function rewriteActionPositions(
    positions: readonly number[],
    newPositionByOriginalIndex: ReadonlyMap<number, number>
): number[] | null {
    const rewritten: number[] = [];
    for (const position of positions) {
        const newPosition = newPositionByOriginalIndex.get(position);
        if (newPosition === undefined) {
            return null;
        }
        rewritten.push(newPosition);
    }
    return rewritten;
}

/**
 * The subset route can drop actions a carried selector's own list item produced: keep a record
 * only when every one of its `actionPositions` survived into the subset, then rewrite those
 * positions to their new indexes in the replacement's `actions`. Coverage is checked against the
 * record's own positions rather than its `stableIds` because a *different* item's kept action can
 * touch the same ids the record resolved to (for example, a `where`-selected command targeting the
 * same track a `match` selector also resolved) — comparing ids alone would carry the record forward
 * for a subset that dropped every action the record's item produced.
 */
function filterCarriedMatchSelectorPredicates(
    matchSelectorPredicates: readonly SemanticCommandListMatchSelectorRecord[] | undefined,
    includedActionIndexes: readonly number[]
): SemanticCommandListMatchSelectorRecord[] | undefined {
    if (!matchSelectorPredicates) {
        return undefined;
    }
    const newPositionByOriginalIndex = new Map(
        includedActionIndexes.map((originalIndex, newIndex) => [originalIndex, newIndex])
    );
    const kept = matchSelectorPredicates.flatMap((record) => {
        const actionPositions = rewriteActionPositions(record.actionPositions, newPositionByOriginalIndex);
        return actionPositions === null ? [] : [{ ...record, actionPositions }];
    });
    return kept.length === 0 ? undefined : kept;
}

type CarriedSelectionResult =
    | {
          status: 'carried';
          affectedIds: readonly string[];
          matchSelectorPredicates: SemanticCommandListMatchSelectorRecord[] | undefined;
      }
    | Extract<ReproposePendingChatActionsResult, { status: 'rejected' }>;

/**
 * Narrow the confirmation's carried affected ids and `match` selector records to the subset
 * route's included actions, then replay whatever selectors survive against the live project
 * before the caller persists anything derived from them.
 */
function resolveCarriedSelection(
    confirmation: PendingAppActionConfirmation,
    actions: PendingAppActionConfirmation['actions'],
    includedActionIndexes: readonly number[],
    selectsSubset: boolean
): CarriedSelectionResult {
    let affectedIds = confirmation.affectedIds;
    let matchSelectorPredicates = confirmation.approvalSnapshot.matchSelectorPredicates;
    if (selectsSubset) {
        affectedIds = [...new Set(actions.flatMap((action) => getPlannedActionAffectedIds(action)))];
        matchSelectorPredicates = filterCarriedMatchSelectorPredicates(matchSelectorPredicates, includedActionIndexes);
    }
    const revalidation = revalidateApprovedMatchSelectors(matchSelectorPredicates ?? []);
    if (revalidation.status === 'invalidated') {
        return { status: 'rejected', reason: revalidation.detail };
    }
    return { status: 'carried', affectedIds, matchSelectorPredicates };
}

/**
 * Re-anchor a batch to the live project: refresh it onto the current revision, mint the exact
 * risk approval binding that revision earns, and read back the envelope the caller records.
 */
function rebindToCurrentProject(
    workingBatch: WorkingBatch,
    metricGoalState: string | undefined,
    preparedSource?: WorkingBatch
) {
    const refreshed = refreshVersionedCommandBatchForApproval(workingBatch);
    if (refreshed.status === 'conflicted') {
        return { status: 'conflicted' as const, reason: refreshed.reason };
    }
    if (refreshed.status === 'rejected') {
        return { status: 'rejected' as const, reason: refreshed.reason };
    }
    const parsed = parseVersionedCommandBatchEnvelope(
        refreshed.commandBatch.serialized,
        refreshed.commandBatch.authority
    );
    if (parsed.status === 'invalid') {
        return { status: 'rejected' as const, reason: parsed.reason };
    }
    let goalState = metricGoalStateCodec(metricGoalState);
    if (preparedSource) {
        goalState = projectPreparedStemSubsetGoalState(goalState, preparedSource, parsed.envelope);
    }
    let approval: ReturnType<typeof compileAgentRiskApproval>;
    try {
        approval = compileAgentRiskApproval({
            commandBatch: refreshed.commandBatch,
            requireExplicitApproval: true,
            metricGoalState: JSON.stringify(
                bindMetricGoalsToBatch({
                    state: goalState,
                    commandBatch: refreshed.commandBatch,
                })
            ),
        });
    } catch (error) {
        return { status: 'rejected' as const, reason: failureReason(error) };
    }
    return { status: 'rebound' as const, approval, parsed, refreshed };
}

function selectsPartialBatch(input: ReproposePendingChatActionsInput, originalCommandIds: readonly string[]): boolean {
    return (
        input.selectedIntentGroupIds !== undefined && input.selectedIntentGroupIds.length !== originalCommandIds.length
    );
}

function parseOriginalReproposalBatch(confirmation: PendingAppActionConfirmation, commandBatch: WorkingBatch) {
    const retiredActionRefusal = readRetiredRuntimeActionRefusal({
        actions: confirmation.actions,
        approvalActions: confirmation.approvalSnapshot.actions,
    });
    if (retiredActionRefusal !== null) {
        return { status: 'rejected' as const, reason: retiredActionRefusal };
    }
    const parsedOriginal = parseVersionedCommandBatchEnvelope(commandBatch.serialized, commandBatch.authority);
    if (parsedOriginal.status === 'invalid') {
        return { status: 'rejected' as const, reason: parsedOriginal.reason };
    }
    const retiredCommandRefusal = readRetiredRuntimeActionRefusal({
        operations: parsedOriginal.envelope.commands,
    });
    if (retiredCommandRefusal !== null) {
        return { status: 'rejected' as const, reason: retiredCommandRefusal };
    }
    return parsedOriginal;
}

function selectReproposalBatch(
    input: ReproposePendingChatActionsInput,
    confirmation: PendingAppActionConfirmation,
    envelope: Parameters<typeof previewVersionedCommandBatchEnvelope>[0],
    commandBatch: WorkingBatch
) {
    const originalCommandIds = envelope.commands.map((command) => command.commandId);
    const compileSelection =
        selectsPartialBatch(input, originalCommandIds) ||
        (input.selectedIntentGroupIds !== undefined && holdsPreparedStemResources(confirmation.actions));

    let workingBatch: WorkingBatch = commandBatch;
    let includedOriginalCommandIds: readonly string[] = originalCommandIds;
    if (compileSelection) {
        const selected = compileSelectedSubset(confirmation, envelope, input.selectedIntentGroupIds ?? []);
        if (selected.status !== 'selected') {
            return selected;
        }
        workingBatch = selected.workingBatch;
        includedOriginalCommandIds = selected.includedOriginalCommandIds;
    }
    let selectsSubset = selectsPartialBatch(input, originalCommandIds);
    if (holdsPreparedStemResources(confirmation.actions)) {
        selectsSubset = includedOriginalCommandIds.length !== originalCommandIds.length;
    }
    return { status: 'selected' as const, originalCommandIds, workingBatch, includedOriginalCommandIds, selectsSubset };
}

export function prepareReproposal(input: ReproposePendingChatActionsInput) {
    const confirmation = getPendingActionConfirmation(input.confirmationId);
    if (!confirmation) {
        return { status: 'missing' as const };
    }
    const refusal = admitReproposal(confirmation);
    if (refusal) {
        return refusal;
    }
    const selectionRefusal = readReproposalMidiRefusal(confirmation);
    if (selectionRefusal !== null) {
        return selectionRefusal;
    }
    const { agentApproval, commandBatch } = confirmation.approvalSnapshot;
    if (!commandBatch) {
        return { status: 'rejected' as const, reason: 'The confirmation has no approved command batch to re-preview.' };
    }
    if (!agentApproval) {
        return { status: 'rejected' as const, reason: 'The confirmation has no exact risk approval binding.' };
    }
    const parsedOriginal = parseOriginalReproposalBatch(confirmation, commandBatch);
    if (parsedOriginal.status !== 'valid') {
        return parsedOriginal;
    }
    const selection = selectReproposalBatch(input, confirmation, parsedOriginal.envelope, commandBatch);
    if (selection.status !== 'selected') {
        return selection;
    }
    const { originalCommandIds, workingBatch, includedOriginalCommandIds, selectsSubset } = selection;

    let preparedSource: WorkingBatch | undefined;
    if (selectsSubset && holdsPreparedStemResources(confirmation.actions)) {
        preparedSource = commandBatch;
    }
    const rebound = rebindToCurrentProject(workingBatch, confirmation.approvalSnapshot.metricGoalState, preparedSource);
    if (rebound.status !== 'rebound') {
        return rebound;
    }
    const { parsed: parsedRefreshed, refreshed } = rebound;
    const approval = rebound.approval;

    const { actions, actionLabels, includedActionIndexes } = selectIncludedReproposalPlan(
        confirmation,
        originalCommandIds,
        includedOriginalCommandIds
    );
    const carriedSelection = resolveCarriedSelection(confirmation, actions, includedActionIndexes, selectsSubset);
    if (carriedSelection.status === 'rejected') {
        return carriedSelection;
    }
    return {
        status: 'prepared' as const,
        keptDirectionActionIndexes: includedActionIndexes.flatMap((originalIndex, index) =>
            confirmation.approvalSnapshot.keptDirectionActionIndexes?.includes(originalIndex) ? [index] : []
        ),
        confirmation,
        parsedOriginal,
        originalCommandIds,
        includedOriginalCommandIds,
        selectsSubset,
        parsedRefreshed,
        refreshed,
        approval,
        actions,
        actionLabels,
        carriedSelection,
    };
}
