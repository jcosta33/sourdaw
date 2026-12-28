import { logger } from '#/infra/logger/appLogger';
import { batchStoreUpdates } from '#/infra/store/createStore';
import { captureProjectIdentity } from '#/modules/CrdtDocument/useCases';
import {
    compilePartialCommandBatchAcceptance,
    parseVersionedCommandBatchEnvelope,
    previewVersionedCommandBatchEnvelope,
    refreshVersionedCommandBatchForApproval,
} from '#/modules/Command/useCases';

import { type AgentRunPhase } from '../models/AgentRun';
import { type ChatActionConfirmationStatus } from '../models/Chat';
import { type SemanticCommandListMatchSelectorRecord } from '../models/SemanticCommandList';
import { AgentRunAtomicPersistenceError } from '../stores/agentRunStore';
import { appendChatMessage, removeChatMessage, updateChatMessage } from '../stores/chatStore';
import {
    type PendingAppActionConfirmation,
    getPendingActionConfirmation,
} from '../stores/pendingActionConfirmationStore';

import { admitBatchPreviewEvidence } from './agentRequestOrchestration/admitBatchPreviewEvidence';
import { composeRePreviewedCard } from './agentRequestOrchestration/composeRePreviewedCard';
import { persistPromptActionConfirmation } from './agentRequestOrchestration/persistPromptActionConfirmation';
import { readRePreviewedPlannedLines } from './agentRequestOrchestration/readRePreviewedPlannedLines';
import { readVibeRunBriefDrift } from './agentRequestOrchestration/readVibeRunBriefDrift';
import { reportRePreviewRefusal } from './agentRequestOrchestration/reportRePreviewRefusal';
import { retireSupersededConfirmation } from './agentRequestOrchestration/retireSupersededConfirmation';
import { revalidateApprovedMatchSelectors } from './agentRequestOrchestration/revalidateApprovedMatchSelectors';
import { watchVibeBatchRePreview } from './agentRequestOrchestration/watchVibeBatchRePreview';
import { agentRunLifecycle } from './agentRunLifecycle';
import { approvedProjectRevision } from './approvedProjectRevision';
import { bindMetricGoalsToBatch } from './bindMetricGoalsToBatch';
import { compileAgentRiskApproval } from './compileAgentRiskApproval';
import { describeAgentRunPlanBoundRefusal } from './describeAgentRunPlanBoundRefusal';
import { getPlannedActionAffectedIds } from './getPlannedActionAffectedIds';
import { getProjectContext } from './getProjectContext';
import { metricGoalStateCodec } from './metricGoalStateCodec';
import { prepareMetricGoalPreview } from './prepareMetricGoalPreview';
import { readMidiNoteEditApprovalRefusal } from './readMidiNoteEditApprovalRefusal';
import { readRetiredRuntimeActionRefusal } from './readRetiredRuntimeActionRefusal';
import { stopMeasuredPreviewAudition } from './stopMeasuredPreviewAudition';

type ReproposePendingChatActionsInput = {
    confirmationId: string;
    selectedIntentGroupIds?: readonly string[];
};

export type ReproposePendingChatActionsResult =
    | {
          status: 'reproposed';
          confirmationId: string;
          supersededConfirmationId: string;
          includedIntentGroupIds: string[];
      }
    | { status: 'missing' }
    | { status: 'not_pending'; currentStatus: ChatActionConfirmationStatus }
    | { status: 'rejected'; reason: string }
    | { status: 'conflicted'; reason: string };

type WorkingBatch = NonNullable<PendingAppActionConfirmation['approvalSnapshot']['commandBatch']>;

const SUPERSEDED_REASON = 'Superseded by a re-preview against the current project.';
const SUPERSEDED_MESSAGE = 'This proposal was replaced by a re-preview against the current project.';
const RE_PREVIEW_SUPERSESSION = { reason: SUPERSEDED_REASON, content: SUPERSEDED_MESSAGE };
const ALREADY_REPLACED_REASON = 'A newer proposal already replaced this one.';
const MISSING_RUN_REASON = 'The run this proposal belongs to is no longer recorded.';

const TERMINAL_RUN_PHASES = new Set<AgentRunPhase>(['completed', 'failed', 'cancelled', 'partially-completed']);

function failureReason(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function holdsPreparedStemResources(actions: PendingAppActionConfirmation['actions']): boolean {
    return actions.some((action) => action.type === 'importStemSet' && action.payload.stems.length > 0);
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

type SubsetSelection =
    | { status: 'selected'; workingBatch: WorkingBatch; includedOriginalCommandIds: readonly string[] }
    | Extract<ReproposePendingChatActionsResult, { status: 'rejected' | 'conflicted' }>;

/**
 * Compile the selected groups and everything they depend on into a standalone batch. The
 * preview mints the selection token partial acceptance requires and is released either way,
 * because a retained preview workspace outlives the decision it was opened for.
 */
function compileSelectedSubset(
    confirmation: PendingAppActionConfirmation,
    envelope: Parameters<typeof previewVersionedCommandBatchEnvelope>[0],
    selectedIntentGroupIds: readonly string[]
): SubsetSelection {
    const preview = previewVersionedCommandBatchEnvelope(envelope);
    if (preview.status === 'conflicted') {
        return { status: 'conflicted', reason: preview.reason };
    }
    if (preview.status === 'no-op') {
        return { status: 'rejected', reason: 'The proposal no longer changes the project.' };
    }
    if (preview.status !== 'previewed') {
        return { status: 'rejected', reason: preview.reason };
    }
    try {
        const compiled = compilePartialCommandBatchAcceptance({
            batchId: crypto.randomUUID(),
            previewSelection: preview.partialAcceptance,
            runId: confirmation.runId,
            selectedIntentGroupIds,
        });
        if (compiled.status === 'rejected') {
            return { status: 'rejected', reason: compiled.reason };
        }
        return {
            status: 'selected',
            workingBatch: { authority: compiled.authority, serialized: compiled.serialized },
            includedOriginalCommandIds: compiled.includedOriginalCommandIds,
        };
    } finally {
        preview.resource.release();
    }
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

/** The actions and labels the included commands came from, by their position in the replaced proposal. */
function selectIncludedPlan(
    confirmation: PendingAppActionConfirmation,
    originalCommandIds: readonly string[],
    includedOriginalCommandIds: readonly string[]
) {
    // `compilePendingActionCommandEnvelopes` emits one command per planned action in order, so
    // an original command's position is its action's position in the proposal being replaced.
    const includedCommandIds = new Set(includedOriginalCommandIds);
    const includedActionIndexes = originalCommandIds.flatMap((commandId, index) =>
        includedCommandIds.has(commandId) ? [index] : []
    );
    return {
        includedActionIndexes,
        actions: includedActionIndexes.flatMap((index) => {
            const action = confirmation.actions[index];
            return action ? [action] : [];
        }),
        actionLabels: includedActionIndexes.flatMap((index) => {
            const label = confirmation.actionLabels[index];
            return label === undefined ? [] : [label];
        }),
    };
}

/**
 * Re-anchor a batch to the live project: refresh it onto the current revision, mint the exact
 * risk approval binding that revision earns, and read back the envelope the caller records.
 */
function rebindToCurrentProject(workingBatch: WorkingBatch, metricGoalState: string | undefined) {
    const refreshed = refreshVersionedCommandBatchForApproval(workingBatch);
    if (refreshed.status === 'conflicted') {
        return { status: 'conflicted' as const, reason: refreshed.reason };
    }
    if (refreshed.status === 'rejected') {
        return { status: 'rejected' as const, reason: refreshed.reason };
    }
    let approval: ReturnType<typeof compileAgentRiskApproval>;
    try {
        approval = compileAgentRiskApproval({
            commandBatch: refreshed.commandBatch,
            requireExplicitApproval: true,
            metricGoalState: JSON.stringify(
                bindMetricGoalsToBatch({
                    state: metricGoalStateCodec(metricGoalState),
                    commandBatch: refreshed.commandBatch,
                })
            ),
        });
    } catch (error) {
        return { status: 'rejected' as const, reason: failureReason(error) };
    }
    const parsed = parseVersionedCommandBatchEnvelope(
        refreshed.commandBatch.serialized,
        refreshed.commandBatch.authority
    );
    if (parsed.status === 'invalid') {
        return { status: 'rejected' as const, reason: parsed.reason };
    }
    return { status: 'rebound' as const, approval, parsed, refreshed };
}

/** The fresh batch awaits approval; the batch it replaced is cancelled unless it is the same batch. */
function recordReplacementBatch(
    runId: string,
    replacedBatchId: string,
    envelope: Parameters<typeof previewVersionedCommandBatchEnvelope>[0]
): void {
    agentRunLifecycle.recordBatch({
        runId,
        batch: {
            batchId: envelope.batchId,
            commandIds: envelope.commands.map((command) => command.commandId),
            status: 'waiting-for-approval',
            receiptIdentity: null,
        },
    });
    if (envelope.batchId !== replacedBatchId) {
        agentRunLifecycle.updateBatchStatus({ runId, batchId: replacedBatchId, status: 'cancelled' });
    }
}

function selectsPartialBatch(input: ReproposePendingChatActionsInput, originalCommandIds: readonly string[]): boolean {
    return (
        input.selectedIntentGroupIds !== undefined && input.selectedIntentGroupIds.length !== originalCommandIds.length
    );
}

function readReproposalMidiRefusal(
    confirmation: PendingAppActionConfirmation
): Extract<ReproposePendingChatActionsResult, { status: 'rejected' }> | null {
    const reason = readMidiNoteEditApprovalRefusal(confirmation.approvalSnapshot.actions, confirmation.projectRevision);
    return reason === null ? null : { status: 'rejected', reason };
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
        operationTypes: parsedOriginal.envelope.commands.map((command) => command.operation),
    });
    if (retiredCommandRefusal !== null) {
        return { status: 'rejected' as const, reason: retiredCommandRefusal };
    }
    return parsedOriginal;
}

function prepareReproposal(input: ReproposePendingChatActionsInput) {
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
    const originalCommandIds = parsedOriginal.envelope.commands.map((command) => command.commandId);
    const compileSelection =
        selectsPartialBatch(input, originalCommandIds) ||
        (input.selectedIntentGroupIds !== undefined && holdsPreparedStemResources(confirmation.actions));

    let workingBatch: WorkingBatch = commandBatch;
    let includedOriginalCommandIds: readonly string[] = originalCommandIds;
    if (compileSelection) {
        const selected = compileSelectedSubset(
            confirmation,
            parsedOriginal.envelope,
            input.selectedIntentGroupIds ?? []
        );
        if (selected.status !== 'selected') {
            return selected;
        }
        workingBatch = selected.workingBatch;
        includedOriginalCommandIds = selected.includedOriginalCommandIds;
    }
    const selectsSubset = holdsPreparedStemResources(confirmation.actions)
        ? includedOriginalCommandIds.length !== originalCommandIds.length
        : selectsPartialBatch(input, originalCommandIds);

    const rebound = rebindToCurrentProject(workingBatch, confirmation.approvalSnapshot.metricGoalState);
    if (rebound.status !== 'rebound') {
        return rebound;
    }
    const { parsed: parsedRefreshed, refreshed } = rebound;
    const approval = rebound.approval;

    const { actions, actionLabels, includedActionIndexes } = selectIncludedPlan(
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

type PreviewReceipts = Awaited<ReturnType<typeof prepareMetricGoalPreview>>['receipts'];
type PreparedReproposal = Extract<ReturnType<typeof prepareReproposal>, { status: 'prepared' }>;

function persistReproposalConfirmation(
    prepared: PreparedReproposal,
    approval: ReturnType<typeof compileAgentRiskApproval>,
    card: ReturnType<typeof composeRePreviewedCard>,
    previewReceipts: PreviewReceipts
): string | null {
    const { confirmation, parsedRefreshed, refreshed, actions, actionLabels, carriedSelection, selectsSubset } =
        prepared;
    const assistantMessageId = `msg-${crypto.randomUUID()}`;
    appendChatMessage({
        id: assistantMessageId,
        role: 'assistant',
        content: card.content,
        timestamp: Date.now(),
        isCommandAction: true,
    });
    let persistedId: string | null;
    try {
        persistedId = persistPromptActionConfirmation({
            runId: confirmation.runId,
            prompt: confirmation.prompt,
            assistantMessageId,
            actions,
            actionLabels,
            commandEnvelopes: refreshed.commandEnvelopes,
            commandBatch: refreshed.commandBatch,
            agentApproval: approval,
            metricGoalState: approval.metricGoalState ?? undefined,
            affectedIds: [...carriedSelection.affectedIds],
            protectedUnchanged: confirmation.protectedUnchanged,
            // Rebinding here (`rebindToCurrentProject`) reuses the original resolved target ids embedded
            // in the working batch's commands rather than re-resolving any `match` selector, so this
            // re-preview is itself a point where a selector could go stale unnoticed; `revalidateApprovedMatchSelectors`
            // above already replayed the filtered set (subset-covered only) against the live project and
            // rejected before persisting anything if any selector no longer resolves the same targets. What
            // survives that check is carried forward so a later `resolveConfirmationAdmission`
            // changed-revision re-resolution keeps guarding a reproposed confirmation the same way it
            // guards a first-proposed one.
            matchSelectorPredicates: carriedSelection.matchSelectorPredicates,
            // A subset no longer says which recipe built what it keeps, so it claims none: provenance is
            // carried only for the whole proposal, never guessed for a part of it.
            adoptedRecipes: selectsSubset ? undefined : confirmation.approvalSnapshot.adoptedRecipes,
            // Persistence binds it to this batch's digest and revision, as it binds a first proposal's.
            measuredPreview: card.measuredPreview,
            previewReceipts,
            vibeValueChoice: selectsSubset ? undefined : confirmation.approvalSnapshot.vibeValueChoice,
            // A brief card is one action, so only the whole proposal keeps the lines.
            plannedRunLines: readRePreviewedPlannedLines(confirmation, selectsSubset),
            // The offered readings stay bound to the original revision's goals, so a re-preview offers none to choose;
            // the lines above list them without promising a choice.
            briefReadings: undefined,
            keptDirectionActionIndexes: prepared.keptDirectionActionIndexes,
            workflowCapabilityId: confirmation.approvalSnapshot.workflowCapabilityId,
            // A re-preview replaces one batch of a schedule with the same batch, so it keeps its place.
            batchPosition: confirmation.approvalSnapshot.batchPosition,
            protectionFacts: confirmation.approvalSnapshot.protectionFacts,
            executionMode: confirmation.executionMode,
            group: {
                groupId: confirmation.groupId ?? parsedRefreshed.envelope.batchId,
                groupLabel: confirmation.groupLabel ?? confirmation.prompt,
            },
            projectRevision: refreshed.currentRevision,
            parsedCommandBatch: parsedRefreshed,
            content: card.content,
            supersedes: confirmation.id,
            preparedStemReplacement: holdsPreparedStemResources(confirmation.actions)
                ? {
                      expectedOriginal: confirmation,
                      reason: SUPERSEDED_REASON,
                      stillAuthorized: () => {
                          const run = agentRunLifecycle.get(confirmation.runId);
                          return (
                              run?.phase === 'waiting-for-approval' &&
                              run.cancellation.requestedAt === null &&
                              refreshed.commandBatch.authority.projectId === captureProjectIdentity() &&
                              approvedProjectRevision.matchesLive(refreshed.currentRevision)
                          );
                      },
                      commitRun: (planUpdate) => {
                          agentRunLifecycle.replaceBatchAtomically({
                              planUpdate,
                              runId: confirmation.runId,
                              replacedBatchId: prepared.parsedOriginal.envelope.batchId,
                              expectedCommandIds: prepared.parsedOriginal.envelope.commands.map(
                                  (command) => command.commandId
                              ),
                              batch: {
                                  batchId: parsedRefreshed.envelope.batchId,
                                  commandIds: parsedRefreshed.envelope.commands.map((command) => command.commandId),
                                  status: 'waiting-for-approval',
                                  receiptIdentity: null,
                              },
                          });
                      },
                      onStored: () => {
                          updateChatMessage(confirmation.assistantMessageId, {
                              pendingActionConfirmationStatus: 'invalidated',
                              error: SUPERSEDED_REASON,
                              content: SUPERSEDED_MESSAGE,
                          });
                      },
                  }
                : undefined,
        });
    } catch (error) {
        removeChatMessage(assistantMessageId);
        throw error;
    }
    if (persistedId === null) {
        // The refusal is reported as one line; the replacement card never existed.
        removeChatMessage(assistantMessageId);
    }
    return persistedId;
}

async function prepareRefreshedMetricProof(
    prepared: PreparedReproposal,
    goalState: NonNullable<ReturnType<typeof metricGoalStateCodec>>,
    context: ReturnType<typeof getProjectContext>
): Promise<
    | { status: 'rejected'; reason: string }
    | { status: 'measured'; proof: Awaited<ReturnType<typeof prepareMetricGoalPreview>> }
> {
    const { confirmation, refreshed } = prepared;
    const watch = watchVibeBatchRePreview(confirmation, context);
    try {
        const proof = await prepareMetricGoalPreview({
            state: goalState,
            commandBatch: refreshed.commandBatch,
            context,
            prompt: confirmation.prompt,
            runId: confirmation.runId,
            onBegin: watch.onBegin,
            onProgress: watch.onProgress,
        });
        return { status: 'measured', proof };
    } catch (error) {
        return { status: 'rejected', reason: failureReason(error) };
    } finally {
        await watch.settle();
    }
}

function proofRefreshStillCurrent(
    live: PendingAppActionConfirmation,
    liveRun: NonNullable<ReturnType<typeof agentRunLifecycle.get>>,
    confirmation: PendingAppActionConfirmation
): boolean {
    return (
        live.status === 'proposed' &&
        live.supersededBy === null &&
        live.approvalSnapshot.metricGoalState === confirmation.approvalSnapshot.metricGoalState &&
        !TERMINAL_RUN_PHASES.has(liveRun.phase)
    );
}

/**
 * Recipe identity is provenance, not a figure: a whole re-preview whose fresh proofs measure the
 * same batch content names the single recipe its measured preview carried. A subset says nothing,
 * and a proof of another batch content is never given the recipe.
 */
function restorePreviewRecipeSource(
    state: NonNullable<ReturnType<typeof metricGoalStateCodec>>,
    confirmation: PendingAppActionConfirmation,
    selectsSubset: boolean
): NonNullable<ReturnType<typeof metricGoalStateCodec>> {
    const measuredPreview = confirmation.approvalSnapshot.measuredPreview;
    if (selectsSubset || measuredPreview?.recipeSource === undefined) {
        return state;
    }
    const source = measuredPreview;
    return {
        ...state,
        proofs: state.proofs.map((proof) => {
            if (proof.preview.batchContentHash !== source.batchContentHash) {
                return proof;
            }
            return { ...proof, preview: { ...proof.preview, recipeSource: source.recipeSource } };
        }),
    };
}

/**
 * Replace a stale or partially accepted proposal with a fresh one bound to the current
 * revision. The run stays alive: the superseded proposal is invalidated and its prepared
 * resources discarded, but nothing cancels the run the musician is still steering.
 */
async function reproposeWithoutReporting(
    input: ReproposePendingChatActionsInput
): Promise<ReproposePendingChatActionsResult> {
    void stopMeasuredPreviewAudition({ confirmationId: input.confirmationId });
    const prepared = prepareReproposal(input);
    if (prepared.status !== 'prepared') {
        return prepared;
    }
    const { confirmation, parsedOriginal, includedOriginalCommandIds, selectsSubset, parsedRefreshed, refreshed } =
        prepared;
    let approval = prepared.approval;
    let previewReceipts: PreviewReceipts = [];

    const goalState = metricGoalStateCodec(approval.metricGoalState);
    let measuredState: typeof goalState = null;
    const context = getProjectContext();
    if (goalState !== null && !goalState.authorities.every((authority) => authority.kind === 'literal')) {
        const measured = await prepareRefreshedMetricProof(
            prepared,
            selectsSubset ? { ...goalState, proofs: [] } : goalState,
            context
        );
        if (measured.status !== 'measured') {
            return measured;
        }
        const live = getPendingActionConfirmation(confirmation.id);
        const liveRun = agentRunLifecycle.get(confirmation.runId);
        if (live === null || liveRun === null || !proofRefreshStillCurrent(live, liveRun, confirmation)) {
            return {
                status: 'rejected',
                reason: 'The proposal changed or stopped while its metric proof was being refreshed.',
            };
        }
        const selectionRefusal = readReproposalMidiRefusal(live);
        if (selectionRefusal !== null) {
            return selectionRefusal;
        }
        measuredState = restorePreviewRecipeSource(measured.proof.state, confirmation, selectsSubset);
        approval = compileAgentRiskApproval({
            commandBatch: refreshed.commandBatch,
            requireExplicitApproval: true,
            metricGoalState: JSON.stringify(measuredState),
        });
        const refusal = admitBatchPreviewEvidence(
            liveRun,
            refreshed.currentRevision,
            approval.metricGoalState,
            measured.proof.receipts
        );
        if (refusal !== null) {
            return { status: 'rejected', reason: describeAgentRunPlanBoundRefusal(refusal) };
        }
        previewReceipts = measured.proof.receipts;
    }
    const card = composeRePreviewedCard({
        confirmation,
        actions: prepared.actions,
        keptDirectionActionIndexes: prepared.keptDirectionActionIndexes,
        context,
        commandBatch: refreshed.commandBatch,
        envelope: parsedRefreshed.envelope,
        measuredState,
        selectsSubset,
    });
    const reproposedConfirmationId = holdsPreparedStemResources(confirmation.actions)
        ? batchStoreUpdates(() => persistReproposalConfirmation(prepared, approval, card, previewReceipts))
        : persistReproposalConfirmation(prepared, approval, card, previewReceipts);
    if (!reproposedConfirmationId) {
        return {
            status: 'rejected',
            reason: holdsPreparedStemResources(confirmation.actions)
                ? 'This proposal or its prepared stem resources are no longer available for re-preview.'
                : 'Prepared action resources exceed the live confirmation limit.',
        };
    }

    if (!holdsPreparedStemResources(confirmation.actions)) {
        await retireSupersededConfirmation(confirmation, reproposedConfirmationId, RE_PREVIEW_SUPERSESSION);
        recordReplacementBatch(confirmation.runId, parsedOriginal.envelope.batchId, parsedRefreshed.envelope);
    }

    return {
        status: 'reproposed',
        confirmationId: reproposedConfirmationId,
        supersededConfirmationId: confirmation.id,
        includedIntentGroupIds: [...includedOriginalCommandIds],
    };
}

/** Re-preview a proposal, saying in the chat why when it cannot be replaced. */
export async function reproposePendingChatActions(
    input: ReproposePendingChatActionsInput
): Promise<ReproposePendingChatActionsResult> {
    let result: ReproposePendingChatActionsResult;
    try {
        result = await reproposeWithoutReporting(input);
    } catch (error) {
        if (!(error instanceof AgentRunAtomicPersistenceError)) {
            throw error;
        }
        logger.error(new Error('Prepared stem re-preview could not save its approval batch', { cause: error }));
        result = {
            status: 'rejected',
            reason: 'The re-preview could not be saved locally. The original proposal is still available.',
        };
    }
    reportRePreviewRefusal(result);
    return result;
}
