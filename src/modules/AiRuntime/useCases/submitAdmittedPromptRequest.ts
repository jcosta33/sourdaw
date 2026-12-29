import { logger } from '#/infra/logger/appLogger';
import { parseVersionedCommandBatchEnvelope } from '#/modules/Command/useCases';
import {
    captureProjectIdentity,
    captureProjectRootIdentity,
    settlePendingProjectWritesAndCaptureRevision,
} from '#/modules/CrdtDocument/useCases';
import { canonicalJson } from '#/utils/canonicalDigest';
import { type AppAction } from '#/utils/handlerContract';

import { AiProposalInvalidatedError } from '../errors/AiProposalInvalidatedError';
import { type AgentExecutionMode } from '../models/AgentExecutionMode';
import { describeAgentRunCreationRefusal } from '../models/AgentResourceLimits';
import { getCreativeSelectionSnapshot } from '../models/CreativeInterpretation';
import { type ModelProviderResult } from '../models/ModelProviderProtocol';
import { aiBackendPreferenceStore } from '../stores/aiBackendPreferenceStore';
import { appendChatMessage } from '../stores/chatStore';
import { describePlanningOutcome } from '../transformers/describePlanningOutcome';
import { describePlanningRejection } from '../transformers/describePlanningRejection';
import { buildPresetContext } from '../transformers/promptParser/parsing';
import { unionProtectedObjects } from '../transformers/unionProtectedObjects';

import { persistPromptActionConfirmation } from './agentRequestOrchestration/persistPromptActionConfirmation';
import {
    AGENT_RUN_CANCELLATION_PERSISTENCE_WARNING,
    AGENT_RUN_FAILURE_PERSISTENCE_WARNING,
    settleAgentRunWorkLeaseSafely,
} from './agentRequestOrchestration/settleAgentRunWorkLeaseSafely';
import { agentRunLifecycle } from './agentRunLifecycle';
import { agentRunWorkLease } from './agentRunWorkLease';
import { agentWorkBudget } from './agentWorkBudget';
import { agentRunCancellation } from './cancelAgentRun';
import { compileAgentActionExecution } from './compileAgentActionExecution';
import { describePlannedAction } from './describePlannedAction';
import { executePromptActionGroup } from './executePromptActionGroup';
import { formatEmptyBatchNotice } from './formatEmptyBatchNotice';
import { getProjectContext } from './getProjectContext';
import { handPromptRequestToChat } from './handPromptRequestToChat';
import { notifyAiAnswer } from './notifyAiAnswer';
import { notifyAiChange } from './notifyAiChange';
import { parsePromptToActions } from './parsePromptToActions';
import { planAndRecordPromptBarRun } from './planAndRecordPromptBarRun';
import { type PlannedPromptActions, planPromptActions } from './planPromptActions';
import { unionProposalProtectionFacts } from './proposalShape/proposalGroundingBasis';
import { recordAgentProviderUsage } from './recordAgentProviderUsage';
import { settledProjectContentMatches } from './settledProjectContentMatches';
import { preparedStemImportResources } from './stemImport/registerPreparedStemImportResources';
import { stopMeasuredPreviewAudition } from './stopMeasuredPreviewAudition';
import { getApplicationProtectedObjects } from './workflowScopes/getApplicationProtectedObjects';

export type PromptRequestSource = 'prompt-bar' | 'preset';

const NO_PROMPT_ACTIONS_NOTICE = 'No actions matched. Try rephrasing, or use the AI Chat panel for open-ended help.';

type SubmitAdmittedPromptRequestInput = {
    prompt: string;
    source: PromptRequestSource;
    requiresConfirmation?: boolean;
    signal?: AbortSignal;
} & (
    | { preset: NonNullable<Parameters<typeof parsePromptToActions>[0]['preset']>; actions?: never }
    | { preset?: never; actions?: readonly AppAction[] }
);

export type SubmitAdmittedPromptRequestResult =
    | {
          status: Awaited<ReturnType<typeof executePromptActionGroup>>['status'] | 'rejected';
          runId: string;
      }
    | { status: 'awaiting-approval'; runId: string; confirmationId: string }
    | { status: 'needs-user-decision'; runId: string }
    /** The request runs in the agent chat instead; the Prompt Bar shows no approval of its own. */
    | { status: 'handed-off'; runId: string };

function getPromptRunMode(_source: PromptRequestSource): AgentExecutionMode {
    return 'apply';
}

function resolvePromptBarProtections(planned: PlannedPromptActions): {
    targetIds: string[];
    names: Map<string, string>;
} {
    const protectedUnchanged = unionProtectedObjects(
        getApplicationProtectedObjects({
            actions: planned.result.actions,
            context: planned.context,
            workflowCapabilityId: planned.result.workflowCapabilityId,
        }),
        planned.result.protectionFacts?.protectedUnchanged ?? []
    );
    return {
        targetIds: protectedUnchanged.map((object) => object.id),
        names: new Map(protectedUnchanged.map((object) => [object.id, object.name])),
    };
}

function mapProtectedTargets(
    protectedTargetIds: readonly string[],
    protectedNames: ReadonlyMap<string, string>
): Array<{ id: string; name: string }> {
    return protectedTargetIds.map((id) => ({ id, name: protectedNames.get(id) ?? id }));
}

function parseCompiledBatchEnvelope(commandBatch: {
    serialized: string;
    authority: Parameters<typeof parseVersionedCommandBatchEnvelope>[1];
}) {
    const parsed = parseVersionedCommandBatchEnvelope(commandBatch.serialized, commandBatch.authority);
    if (parsed.status === 'invalid') {
        throw new Error(parsed.reason);
    }
    return parsed;
}

async function finishUnrecordedPlanOutcome(
    status: 'rejected' | 'needs-user-decision',
    runId: string,
    signal: AbortSignal | undefined,
    cancelAfterAbort: () => Promise<void>
): Promise<SubmitAdmittedPromptRequestResult> {
    if (signal?.aborted) {
        await cancelAfterAbort();
    }
    return { status, runId };
}

function transitionTerminalRun(runId: string, phase: 'completed' | 'failed' | 'cancelled'): void {
    const run = agentRunLifecycle.get(runId);
    if (run && !['completed', 'failed', 'cancelled', 'partially-completed'].includes(run.phase)) {
        agentRunLifecycle.transitionPhase({ runId, phase });
    }
}

async function planSelectedPresetRequest(
    input: Pick<SubmitAdmittedPromptRequestInput, 'prompt' | 'preset' | 'signal'> & {
        preset: NonNullable<SubmitAdmittedPromptRequestInput['preset']>;
    },
    projectRevision: string
): Promise<PlannedPromptActions> {
    const projectRoot = captureProjectRootIdentity();
    const context = getProjectContext();
    const selection = canonicalJson(getCreativeSelectionSnapshot(context));
    const presetContext = canonicalJson(buildPresetContext(context));
    if (!settledProjectContentMatches(projectRevision)) {
        throw new AiProposalInvalidatedError();
    }
    const result = await parsePromptToActions({
        prompt: input.prompt,
        context,
        projectRevision,
        preset: input.preset,
        signal: input.signal,
        providerPlanning: 'disabled',
    });
    if (!input.signal?.aborted) {
        const currentContext = getProjectContext();
        if (
            captureProjectRootIdentity() !== projectRoot ||
            !settledProjectContentMatches(projectRevision) ||
            canonicalJson(getCreativeSelectionSnapshot(currentContext)) !== selection ||
            canonicalJson(buildPresetContext(currentContext)) !== presetContext
        ) {
            throw new AiProposalInvalidatedError();
        }
    }
    return { context, result, projectRevision };
}

/**
 * Admits submitting prompt surfaces into one persistent run before either local
 * planning or provider work starts. Presentation receives canonical confirmation
 * identifiers; command approval and execution remain application-owned.
 */
export async function submitAdmittedPromptRequest(
    input: SubmitAdmittedPromptRequestInput
): Promise<SubmitAdmittedPromptRequestResult> {
    const prompt = input.prompt.trim();
    const runId = `agent-run-${crypto.randomUUID()}`;
    const createdRevision = settlePendingProjectWritesAndCaptureRevision();
    const canPlanWithProvider = input.actions === undefined && input.preset === undefined;
    const admission = agentRunLifecycle.create({
        runId,
        request: prompt,
        mode: getPromptRunMode(input.source),
        createdRevision,
        requestedRoute: canPlanWithProvider ? (aiBackendPreferenceStore.value ?? 'auto') : undefined,
    });
    if (admission.status === 'hard-limit-reached') {
        notifyAiChange(describeAgentRunCreationRefusal(admission.reason), []);
        return { status: 'rejected', runId };
    }
    agentRunLifecycle.transitionPhase({ runId, phase: 'planning', revision: createdRevision });
    void stopMeasuredPreviewAudition();

    let cancellationAttempt: Promise<void> | null = null;
    let cancellationWarningReported = false;
    const reportCancellationPersistenceFailure = (error: unknown): never => {
        logger.error(new Error('Prompt request cancellation persistence failed', { cause: error }));
        if (!cancellationWarningReported) {
            cancellationWarningReported = true;
            notifyAiChange(AGENT_RUN_CANCELLATION_PERSISTENCE_WARNING, []);
        }
        throw error;
    };
    const startCancellation = (): Promise<void> => {
        if (!cancellationAttempt) {
            cancellationAttempt = agentRunCancellation
                .cancel({ runId, reason: 'Prompt request cancelled by the user.' })
                .then(() => undefined)
                .catch(reportCancellationPersistenceFailure);
        }
        return cancellationAttempt;
    };
    const cancelAfterAbort = async (): Promise<void> => {
        try {
            await startCancellation();
        } catch {
            // The cancellation attempt reports its persistence warning once.
        }
    };
    const onAbort = () => void cancelAfterAbort();
    input.signal?.addEventListener('abort', onAbort, { once: true });
    let providerLease: Extract<ReturnType<typeof agentRunWorkLease.claim>, { status: 'claimed' }>['lease'] | null =
        null;
    let providerSettlement: ReturnType<typeof settleAgentRunWorkLeaseSafely> | null = null;
    let pendingProviderResult: ModelProviderResult | null = null;
    let planOwnedActions: readonly AppAction[] = [];
    let planResourcesTransferred = false;
    let planResourcesReleased = false;
    const recordPendingProviderResult = (terminal: boolean): void => {
        if (!pendingProviderResult) {
            return;
        }
        recordAgentProviderUsage(runId, pendingProviderResult, pendingProviderResult.correlationId, { terminal });
        pendingProviderResult = null;
    };
    const settleProvider = (terminalState: 'completed' | 'failed' | 'cancelled') => {
        if (!providerLease) {
            return null;
        }
        if (providerSettlement) {
            return providerSettlement;
        }
        providerSettlement = settleAgentRunWorkLeaseSafely({
            lease: providerLease,
            terminalState,
            evidence: 'none',
            settle: agentRunWorkLease.settle,
            reportFailure: (error) => {
                logger.error(new Error('Prompt provider lease settlement failed', { cause: error }));
            },
        });
        return providerSettlement;
    };
    const releasePlanOwnedStemResources = async (): Promise<void> => {
        if (planResourcesTransferred || planResourcesReleased) {
            return;
        }
        planResourcesReleased = true;
        const stems = planOwnedActions.flatMap((action) =>
            action.type === 'importStemSet' ? action.payload.stems : []
        );
        if (stems.length === 0) {
            return;
        }
        try {
            await preparedStemImportResources.discard({ runId, stems });
        } catch (error) {
            logger.error(new Error('Prompt planning stem resource cleanup failed', { cause: error }));
        }
    };

    try {
        if (input.preset !== undefined && input.actions !== undefined) {
            transitionTerminalRun(runId, 'failed');
            notifyAiChange('Command not executed: a selected preset cannot include caller actions.', []);
            return { status: 'rejected', runId };
        }
        if (canPlanWithProvider) {
            const claim = agentRunWorkLease.claim({
                runId,
                workId: 'provider-planning',
                ownerKind: 'provider',
                cleanupOwner: 'provider-adapter',
                idempotencyKey: `provider:prompt:${runId}`,
                receiptIdentity: `provider:prompt:${runId}`,
                idempotent: false,
                retriable: true,
                operation: 'read',
            });
            if (claim.status !== 'claimed') {
                transitionTerminalRun(runId, 'failed');
                notifyAiChange(
                    `Command not executed: prompt provider work could not be claimed (${claim.status}).`,
                    []
                );
                return { status: 'rejected', runId };
            }
            providerLease = claim.lease;
        }

        if (input.signal?.aborted) {
            await cancelAfterAbort();
            return { status: 'rejected', runId };
        }

        let planned: PlannedPromptActions;
        if (input.preset !== undefined) {
            planned = await planSelectedPresetRequest(
                { prompt, preset: input.preset, signal: input.signal },
                createdRevision
            );
        } else if (input.actions === undefined) {
            planned = await planPromptActions({
                prompt,
                signal: input.signal,
                streamIdentity: { runId, requestId: `prompt-planning:${runId}`, cancellationGeneration: 0 },
                chatHandOff: true,
                onProviderAttempt: ({ backend, correlationId, estimatedTotalTokens, estimate }) => {
                    const category = backend === 'cloud' ? 'remoteTokens' : 'localAnalysis';
                    const reservation = agentRunLifecycle.reserveBudget({
                        runId,
                        attemptId: correlationId,
                        category,
                        estimate: estimatedTotalTokens,
                        provenance: 'versioned-estimate',
                        estimateMethod: estimate.method,
                    });
                    return reservation.status === 'reserved'
                        ? { status: 'admitted' as const }
                        : { status: 'rejected' as const, reason: reservation.reason ?? 'agent budget limit' };
                },
                onLocalWorkAttempt: agentWorkBudget.admitStemPreparation(runId),
                onProviderResult: (result) => {
                    recordPendingProviderResult(false);
                    pendingProviderResult = result;
                },
            });
        } else {
            planned = {
                context: getProjectContext(),
                result: {
                    actions: [...input.actions],
                    rawText: prompt,
                    requiresConfirmation: false,
                    planningOutcome: { kind: 'proposal' as const },
                },
                projectRevision: createdRevision,
            };
        }

        planOwnedActions = planned.result.actions;
        recordPendingProviderResult(true);
        if (input.signal?.aborted) {
            await cancelAfterAbort();
            await releasePlanOwnedStemResources();
            return { status: 'rejected', runId };
        }
        const completedProviderSettlement = settleProvider('completed');
        const currentRun = agentRunLifecycle.get(runId);
        if (
            currentRun?.phase === 'cancelled' ||
            currentRun?.phase === 'partially-completed' ||
            (completedProviderSettlement !== null &&
                (!completedProviderSettlement.accepted || completedProviderSettlement.warning !== null))
        ) {
            if (completedProviderSettlement?.warning) {
                notifyAiChange(`Prompt plan was not materialized: ${completedProviderSettlement.warning}`, []);
            }
            await releasePlanOwnedStemResources();
            return { status: 'rejected', runId };
        }

        // The outcome kind is read before the actions: an answer says the run changes nothing, so no
        // batch that arrived beside it may run.
        const planningOutcome = planned.result.planningOutcome;
        if (planningOutcome?.kind === 'answer') {
            await releasePlanOwnedStemResources();
            if (input.signal?.aborted) {
                await cancelAfterAbort();
                return { status: 'rejected', runId };
            }
            const run = agentRunLifecycle.get(runId);
            if (
                !run ||
                ['completed', 'failed', 'cancelled', 'partially-completed'].includes(run.phase) ||
                (providerLease !== null && run.cancellation.generation !== providerLease.cancellationGeneration)
            ) {
                return { status: 'rejected', runId };
            }
            if (!settledProjectContentMatches(planned.projectRevision)) {
                throw new AiProposalInvalidatedError();
            }
            const answeredProjectIdentity = captureProjectIdentity();
            transitionTerminalRun(runId, 'completed');
            const answerText = describePlanningOutcome(planningOutcome);
            if (answerText === null) {
                notifyAiChange(NO_PROMPT_ACTIONS_NOTICE, []);
            } else if (planningOutcome.suggestion === undefined) {
                notifyAiAnswer({
                    prompt,
                    text: answerText,
                    evidence: planningOutcome.evidence,
                    projectIdentity: answeredProjectIdentity,
                    projectRevision: planned.projectRevision,
                });
            } else {
                notifyAiAnswer({
                    prompt,
                    text: answerText,
                    evidence: planningOutcome.evidence,
                    suggestion: planningOutcome.suggestion,
                    projectIdentity: answeredProjectIdentity,
                    projectRevision: planned.projectRevision,
                });
            }
            return { status: 'no-op', runId };
        }
        if (planningOutcome?.kind === 'chat-hand-off') {
            await releasePlanOwnedStemResources();
            if (input.signal?.aborted) {
                await cancelAfterAbort();
                return { status: 'rejected', runId };
            }
            const handOff = handPromptRequestToChat({
                prompt,
                reason: planningOutcome.reason,
                endPromptRun: (phase) => transitionTerminalRun(runId, phase),
            });
            return handOff === 'handed-off' ? { status: 'handed-off', runId } : { status: 'rejected', runId };
        }
        if (planned.result.rejectionReason) {
            transitionTerminalRun(runId, 'failed');
            await releasePlanOwnedStemResources();
            notifyAiChange(`Command not executed: ${describePlanningRejection(planned.result.rejectionReason)}`, []);
            return { status: 'rejected', runId };
        }
        // The prompt bar approves and executes one batch. Its planner hands a schedule to the chat above;
        // a schedule reaching here without that outcome is still never approved as one batch.
        if (planned.result.batchSchedule !== undefined) {
            transitionTerminalRun(runId, 'failed');
            await releasePlanOwnedStemResources();
            notifyAiChange(
                `Command not executed: this request runs as ${String(planned.result.batchSchedule.total)} successive batches; run it from the agent chat.`,
                []
            );
            return { status: 'rejected', runId };
        }
        // The prompt bar plans without a thread, so the planner refuses any `refines`; a refinement
        // reaching here anyway has no pending card it may retire, and a second card for the same
        // change must never be persisted beside the one it meant to replace.
        if (planned.result.refines !== undefined) {
            transitionTerminalRun(runId, 'failed');
            await releasePlanOwnedStemResources();
            notifyAiChange('Command not executed: only the agent chat can refine a pending proposal.', []);
            return { status: 'rejected', runId };
        }
        if (planned.result.actions.length === 0) {
            transitionTerminalRun(runId, 'completed');
            await releasePlanOwnedStemResources();
            const baseText = describePlanningOutcome(planned.result.planningOutcome) ?? NO_PROMPT_ACTIONS_NOTICE;
            const args = { baseText, outcome: planned.result.planningOutcome, prompt, context: planned.context };
            notifyAiChange(formatEmptyBatchNotice(args), []);
            return { status: 'no-op', runId };
        }

        const actionLabels = planned.result.actions.map((action) =>
            describePlannedAction({ action, context: planned.context })
        );
        const protections = resolvePromptBarProtections(planned);
        const compiled = compileAgentActionExecution({
            actions: planned.result.actions,
            metricGoalState: planned.result.metricGoalState,
            recordedConstraints: planned.result.protectionFacts?.perceptualConstraints,
            actionCommandGraph: planned.result.actionCommandGraph,
            actionLabels,
            context: planned.context,
            group: { groupId: `prompt-${runId}`, groupLabel: 'Prompt action' },
            intent: prompt,
            projectRevision: planned.projectRevision,
            protectedTargetIds: protections.targetIds,
            runId,
            mode: 'apply',
            requiresConfirmation: planned.result.requiresConfirmation || input.requiresConfirmation === true,
        });
        const parsed = parseCompiledBatchEnvelope(compiled.commandBatch);
        const authority = compiled.commandBatch.authority;
        const planOutcome = await planAndRecordPromptBarRun({
            runId,
            prompt,
            actionLabels,
            metricGoalState: compiled.metricGoalState,
            requiresConfirmation: compiled.requiresConfirmation,
            plannedResult: planned.result,
            envelope: parsed.envelope,
            authority,
            revision: planned.projectRevision,
            signal: input.signal,
            transitionFailed: () => transitionTerminalRun(runId, 'failed'),
            releasePlanOwnedStemResources,
        });
        if (planOutcome !== 'recorded') {
            return finishUnrecordedPlanOutcome(planOutcome, runId, input.signal, cancelAfterAbort);
        }

        const execute = async (
            successVerb?: 'Confirmed',
            signal: AbortSignal | undefined = input.signal,
            onResourceOwnershipAcquired?: () => void
        ): ReturnType<typeof executePromptActionGroup> =>
            executePromptActionGroup({
                actions: planned.result.actions,
                prompt,
                projectRevision: planned.projectRevision,
                executionMode: planned.result.executionMode,
                signal,
                runId,
                unplannedChordNotice: null,
                // The allow path carries its compiled approval separately from
                // the confirmation-flow approval; either one binds the batch to
                // an observer-capable approval binding.
                prepared: { ...compiled, agentApproval: compiled.allowApproval ?? compiled.agentApproval },
                ...(successVerb ? { successVerb } : {}),
                ...(onResourceOwnershipAcquired ? { onResourceOwnershipAcquired } : {}),
            });

        if (compiled.requiresConfirmation) {
            const assistantMessageId = `prompt-message-${crypto.randomUUID()}`;
            appendChatMessage({
                id: assistantMessageId,
                role: 'assistant',
                content: prompt,
                timestamp: Date.now(),
                isCommandAction: true,
            });
            const protectedUnchanged = mapProtectedTargets(authority.scope.protectedTargetIds, protections.names);
            const confirmationId = persistPromptActionConfirmation({
                runId,
                prompt,
                assistantMessageId,
                actions: planned.result.actions,
                actionLabels,
                commandEnvelopes: compiled.commandEnvelopes,
                commandBatch: compiled.commandBatch,
                agentApproval: compiled.agentApproval,
                affectedIds: [...authority.scope.targetIds],
                protectedUnchanged,
                protectionFacts: unionProposalProtectionFacts(planned.result.protectionFacts, {
                    protectedUnchanged,
                    protectedControls: [],
                }),
                matchSelectorPredicates: planned.result.matchSelectorPredicates,
                adoptedRecipes: planned.result.adoptedRecipes,
                measuredPreview: planned.result.measuredPreview,
                metricGoalState: compiled.metricGoalState,
                executionMode: planned.result.executionMode,
                group: { groupId: `prompt-${runId}`, groupLabel: 'Prompt action' },
                projectRevision: planned.projectRevision,
                parsedCommandBatch: parsed,
                content: prompt,
                onResourceOwnershipAcquired: () => {
                    planResourcesTransferred = true;
                },
            });
            return confirmationId === null
                ? { status: 'rejected', runId }
                : { status: 'awaiting-approval', runId, confirmationId };
        }

        const execution = await execute(undefined, input.signal, () => {
            planResourcesTransferred = true;
        });
        return { status: execution.status, runId };
    } catch (error) {
        recordPendingProviderResult(true);
        if (input.signal?.aborted) {
            await cancelAfterAbort();
            await releasePlanOwnedStemResources();
            return { status: 'rejected', runId };
        }
        await releasePlanOwnedStemResources();
        const failedProviderSettlement = settleProvider('failed');
        let terminalWarning = failedProviderSettlement?.warning ?? null;
        if (!providerLease || (failedProviderSettlement?.accepted && failedProviderSettlement.warning === null)) {
            try {
                transitionTerminalRun(runId, 'failed');
            } catch (terminalError) {
                logger.error(
                    new Error('Prompt request failure terminalization could not be persisted', { cause: terminalError })
                );
                terminalWarning = AGENT_RUN_FAILURE_PERSISTENCE_WARNING;
            }
        }
        if (terminalWarning) {
            const message = error instanceof Error ? error.message : String(error);
            notifyAiChange(`Command not executed: ${message}. ${terminalWarning}`, []);
        }
        throw error;
    } finally {
        input.signal?.removeEventListener('abort', onAbort);
    }
}
