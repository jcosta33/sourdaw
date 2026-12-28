import { captureProjectIdentity } from '#/modules/CrdtDocument/useCases';

import { type AgentExecutionMode } from '../../models/AgentExecutionMode';
import { type BriefReadings } from '../../models/BriefReading';
import { type ProposalProtectionFacts } from '../../models/ProposalGroundingBasis';
import { appendChatMessage, updateChatMessage } from '../../stores/chatStore';
import { normalizeAgentFailure } from '../agentErrorAndSaga';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { appendUserChatMessage } from '../appendUserChatMessage';
import { unionProposalProtectionFacts } from '../proposalShape/proposalGroundingBasis';
import { readUnplannedChordMentionNotice } from '../readUnplannedChordMentionNotice';

import { describeChatConfirmation } from './describeChatConfirmation';
import { executeImmediatePromptCommand } from './executeImmediatePromptCommand';
import { executePromptCommandPreview } from './executePromptCommandPreview';
import { materializePromptCommandPlan } from './materializePromptCommandPlan';
import { measureAdoptedRecipeProposal } from './measureAdoptedRecipeProposal';
import { persistPromptActionConfirmation } from './persistPromptActionConfirmation';
import {
    type AdmittedRefinement,
    type AgentApplyReceipt,
    type ExecutePromptChatPlanActionsInput,
    type PromptChatPlanContext,
    type PromptChatRequestInput,
    type PromptPlanResult,
    type PromptRequestAdmission,
    type PromptRequestState,
} from './promptChatRequestContracts';
import { readAdoptedRecipeMetricState } from './readAdoptedRecipeMetricState';
import { readConfirmationMeasurement } from './readConfirmationMeasurement';
import { recordPromptChatTerminalFailure } from './recordPromptChatTerminalFailure';
import { refinedProposalSupersession } from './supersedeRefinedProposal';

type PromptChatActionMode = Exclude<AgentExecutionMode, 'explain'>;

type PromptChatConfirmationDescription = ReturnType<typeof describeChatConfirmation>;

type MaterializedPromptChatPlan = Exclude<ReturnType<typeof materializePromptCommandPlan>, { status: 'terminal' }>;

type PromptChatCommandGroup = MaterializedPromptChatPlan['commandGroup'];

type CompiledPromptChatExecution = MaterializedPromptChatPlan['compiledActionExecution'];

type ConfirmedPromptChatExecution = Extract<CompiledPromptChatExecution, { requiresConfirmation: true }>;

type ParsedPromptChatBatch = MaterializedPromptChatPlan['parsedCommandBatch'];

function getBatchPosition(
    batchSchedule: PromptPlanResult['batchSchedule']
): { index: number; total: number } | undefined {
    if (batchSchedule === undefined) {
        return undefined;
    }
    return { index: batchSchedule.position, total: batchSchedule.total };
}

function getPromptChatBriefReadings(
    request: PromptChatRequestInput,
    result: PromptPlanResult
): BriefReadings | undefined {
    if (result.briefReadings === undefined) {
        return undefined;
    }
    return { ...result.briefReadings, trustCeiling: request.options?.trustCeiling ?? null };
}

function getPromptChatConfirmationContent(
    confirmationDescription: PromptChatConfirmationDescription,
    result: PromptPlanResult
): string {
    if (result.plannedRunLines === undefined) {
        return confirmationDescription.content;
    }
    return [confirmationDescription.content, '', ...result.plannedRunLines].join('\n');
}

function announcePromptChatActionExecution(
    request: PromptChatRequestInput,
    admission: PromptRequestAdmission,
    state: PromptRequestState
): string {
    appendUserChatMessage({
        id: `msg-${crypto.randomUUID()}`,
        role: 'user',
        content: request.userText,
        timestamp: Date.now(),
        isCommandAction: true,
    });
    const assistantMessageId = `msg-${crypto.randomUUID()}`;
    state.assistantMessageId = assistantMessageId;
    appendChatMessage({
        id: assistantMessageId,
        role: 'assistant',
        content: 'Executing...',
        timestamp: Date.now(),
        isCommandAction: true,
        agentRunId: admission.runId,
        projectId: captureProjectIdentity(),
    });
    return assistantMessageId;
}

function describePromptChatConfirmation(
    request: PromptChatRequestInput,
    result: PromptPlanResult,
    context: PromptChatPlanContext,
    refinement: AdmittedRefinement | null
): PromptChatConfirmationDescription {
    // A refinement's own text rarely restates what the chain protects, so the card it replaces
    // and the basis it inherited carry those protections into its scope, preflight and card.
    const refinedCardProtections = refinement?.confirmation.protectedUnchanged ?? [];
    return describeChatConfirmation({
        result,
        context,
        prompt: request.userText,
        refinedCardProtections,
    });
}

function collectPromptChatProtectionFacts(
    result: PromptPlanResult,
    refinement: AdmittedRefinement | null,
    confirmationDescription: PromptChatConfirmationDescription
): ProposalProtectionFacts {
    const resultProtectionFacts = result.protectionFacts ?? {
        protectedUnchanged: [],
        protectedControls: [],
    };
    const refinementProtectionFacts = refinement?.confirmation.approvalSnapshot.protectionFacts ?? {
        protectedUnchanged: [],
        protectedControls: [],
    };
    return unionProposalProtectionFacts(resultProtectionFacts, refinementProtectionFacts, {
        protectedUnchanged: confirmationDescription.protectedUnchanged,
        protectedControls: [],
    });
}

/** Ends the request when its adopted proposal was stopped or refused while measured; true when nothing is to be persisted. */
function settleUnpersistedAdoptedMeasurement(input: {
    runId: string;
    batchId: string;
    targetIds: string[];
    assistantMessageId: string;
    measurement: Awaited<ReturnType<typeof measureAdoptedRecipeProposal>>;
}): boolean {
    const { runId, batchId, targetIds, assistantMessageId, measurement } = input;
    if (measurement.status === 'stopped') {
        updateChatMessage(assistantMessageId, {
            pendingActionConfirmationStatus: 'cancelled',
            content: 'Cancelled preparation of the proposal.',
        });
        return true;
    }
    if (measurement.status === 'refused') {
        // A plan-bound refusal is no budget being hit: the batch fails and the run records a conflict, as a refused scheduled batch does.
        agentRunLifecycle.updateBatchStatus({ runId, batchId, status: 'failed' });
        recordPromptChatTerminalFailure({
            runId,
            error: normalizeAgentFailure({
                category: 'conflict',
                source: 'command-execution',
                related: { targetIds },
                knownDomain: true,
            }),
            terminal: true,
        });
        updateChatMessage(assistantMessageId, {
            content: `Command not executed: ${measurement.reason}`,
            error: measurement.reason,
        });
        return true;
    }
    return false;
}

async function measurePromptChatProposal(input: {
    request: PromptChatRequestInput;
    admission: PromptRequestAdmission;
    assistantMessageId: string;
    context: PromptChatPlanContext;
    projectRevision: string;
    compiledActionExecution: ConfirmedPromptChatExecution;
}): Promise<Awaited<ReturnType<typeof measureAdoptedRecipeProposal>> | null> {
    const { request, admission, assistantMessageId, context, projectRevision, compiledActionExecution } = input;
    const adoptedState = readAdoptedRecipeMetricState(compiledActionExecution);
    if (adoptedState === null) {
        return null;
    }
    return measureAdoptedRecipeProposal({
        runId: admission.runId,
        assistantMessageId,
        prompt: request.userText,
        context,
        revision: projectRevision,
        compiled: compiledActionExecution,
        state: adoptedState,
    });
}

async function persistPromptChatConfirmation(input: {
    request: PromptChatRequestInput;
    admission: PromptRequestAdmission;
    releaseStop: () => void;
    result: PromptPlanResult;
    assistantMessageId: string;
    confirmationDescription: PromptChatConfirmationDescription;
    protectionFacts: ProposalProtectionFacts;
    commandGroup: PromptChatCommandGroup;
    compiledActionExecution: ConfirmedPromptChatExecution;
    parsedCommandBatch: ParsedPromptChatBatch;
    projectRevision: string;
    measurement: Awaited<ReturnType<typeof measureAdoptedRecipeProposal>> | null;
    refinedProposal: AdmittedRefinement['confirmation'] | null;
}): Promise<void> {
    const {
        request,
        admission,
        releaseStop,
        result,
        assistantMessageId,
        confirmationDescription,
        protectionFacts,
        commandGroup,
        compiledActionExecution,
        parsedCommandBatch,
        projectRevision,
        measurement,
        refinedProposal,
    } = input;
    if (
        measurement !== null &&
        settleUnpersistedAdoptedMeasurement({
            runId: admission.runId,
            batchId: parsedCommandBatch.envelope.batchId,
            targetIds: confirmationDescription.affectedIds,
            assistantMessageId,
            measurement,
        })
    ) {
        return;
    }
    const { commandEnvelopes, commandBatch } = compiledActionExecution;
    const confirmationId = persistPromptActionConfirmation({
        runId: admission.runId,
        prompt: request.userText,
        assistantMessageId,
        actions: result.actions,
        actionLabels: confirmationDescription.actionLabels,
        commandEnvelopes,
        commandBatch,
        ...readConfirmationMeasurement(measurement, compiledActionExecution),
        affectedIds: confirmationDescription.affectedIds,
        protectedUnchanged: confirmationDescription.protectedUnchanged,
        matchSelectorPredicates: result.matchSelectorPredicates,
        adoptedRecipes: result.adoptedRecipes,
        measuredPreview: result.measuredPreview,
        batchPosition: getBatchPosition(result.batchSchedule),
        protectionFacts,
        briefReadings: getPromptChatBriefReadings(request, result),
        plannedRunLines: result.plannedRunLines,
        workflowCapabilityId: result.workflowCapabilityId,
        executionMode: result.executionMode,
        group: commandGroup,
        projectRevision,
        parsedCommandBatch,
        content: getPromptChatConfirmationContent(confirmationDescription, result),
        supersedes: refinedProposal?.id ?? null,
    });
    if (confirmationId !== null && refinedProposal !== null) {
        // The replacement now waits in this request's run, so a Stop while the refined card
        // retires would cancel the replacement with it and leave neither card applicable.
        releaseStop();
        await refinedProposalSupersession.retire(refinedProposal, confirmationId);
    }
}

async function executePromptChatPreview(input: {
    admission: PromptRequestAdmission;
    aborter: AbortController;
    state: PromptRequestState;
    result: PromptPlanResult;
    projectRevision: string;
    assistantMessageId: string;
    confirmationDescription: PromptChatConfirmationDescription;
    compiledActionExecution: CompiledPromptChatExecution;
    parsedCommandBatch: ParsedPromptChatBatch;
}): Promise<void> {
    const {
        admission,
        aborter,
        state,
        result,
        projectRevision,
        assistantMessageId,
        confirmationDescription,
        compiledActionExecution,
        parsedCommandBatch,
    } = input;
    await executePromptCommandPreview({
        runId: admission.runId,
        assistantMessageId,
        actions: result.actions,
        actionLabels: confirmationDescription.actionLabels,
        abortController: aborter,
        projectRevision,
        commandBatch: compiledActionExecution.commandBatch,
        parsedCommandBatch,
        onExecutionSettlementWarning: (warning) => {
            state.commandExecutionSettlementWarning = warning;
        },
    });
}

async function executePromptChatImmediateActions(input: {
    request: PromptChatRequestInput;
    admission: PromptRequestAdmission;
    aborter: AbortController;
    scheduleNextBatch: () => Promise<void>;
    state: PromptRequestState;
    context: PromptChatPlanContext;
    result: PromptPlanResult;
    projectRevision: string;
    assistantMessageId: string;
    commandGroup: PromptChatCommandGroup;
    compiledActionExecution: CompiledPromptChatExecution;
    parsedCommandBatch: ParsedPromptChatBatch;
}): Promise<AgentApplyReceipt | undefined> {
    const {
        request,
        admission,
        aborter,
        state,
        context,
        result,
        projectRevision,
        assistantMessageId,
        commandGroup,
        compiledActionExecution,
        parsedCommandBatch,
    } = input;
    const notice = readUnplannedChordMentionNotice({ prompt: request.userText, actions: result.actions, context });
    const receipt = await executeImmediatePromptCommand({
        runId: admission.runId,
        prompt: request.userText,
        actions: result.actions,
        assistantMessageId,
        abortController: aborter,
        projectRevision,
        executionMode: result.executionMode,
        group: commandGroup,
        unplannedChordNotice: notice,
        agentApproval: compiledActionExecution.allowApproval,
        commandBatch: compiledActionExecution.commandBatch,
        parsedCommandBatch,
        onExecutionSettlementWarning: (warning) => {
            state.commandExecutionSettlementWarning = warning;
        },
    });
    if (result.batchSchedule !== undefined) {
        await input.scheduleNextBatch();
    }
    return receipt;
}

async function completePromptChatConfirmation(input: {
    request: PromptChatRequestInput;
    admission: PromptRequestAdmission;
    releaseStop: () => void;
    context: PromptChatPlanContext;
    result: PromptPlanResult;
    projectRevision: string;
    assistantMessageId: string;
    confirmationDescription: PromptChatConfirmationDescription;
    protectionFacts: ProposalProtectionFacts;
    commandGroup: PromptChatCommandGroup;
    compiledActionExecution: ConfirmedPromptChatExecution;
    parsedCommandBatch: ParsedPromptChatBatch;
    refinement: AdmittedRefinement | null;
}): Promise<void> {
    const refinedProposal = input.refinement?.confirmation ?? null;
    const measurement = await measurePromptChatProposal({
        request: input.request,
        admission: input.admission,
        assistantMessageId: input.assistantMessageId,
        context: input.context,
        projectRevision: input.projectRevision,
        compiledActionExecution: input.compiledActionExecution,
    });
    await persistPromptChatConfirmation({
        request: input.request,
        admission: input.admission,
        releaseStop: input.releaseStop,
        result: input.result,
        assistantMessageId: input.assistantMessageId,
        confirmationDescription: input.confirmationDescription,
        protectionFacts: input.protectionFacts,
        commandGroup: input.commandGroup,
        compiledActionExecution: input.compiledActionExecution,
        parsedCommandBatch: input.parsedCommandBatch,
        projectRevision: input.projectRevision,
        measurement,
        refinedProposal,
    });
}

function materializePromptChatActions(input: {
    request: PromptChatRequestInput;
    admission: PromptRequestAdmission;
    assistantMessageId: string;
    confirmationDescription: PromptChatConfirmationDescription;
    interactionMode: PromptChatActionMode;
    projectRevision: string;
    context: PromptChatPlanContext;
    result: PromptPlanResult;
}): ReturnType<typeof materializePromptCommandPlan> {
    const { request, admission, assistantMessageId, confirmationDescription, interactionMode, projectRevision } = input;
    return materializePromptCommandPlan({
        userText: request.userText,
        runId: admission.runId,
        assistantMessageId,
        interactionMode,
        trustCeiling: request.options?.trustCeiling,
        resume: request.options?.resume,
        onResumedPlanAccepted: request.options?.onResumedPlanAccepted,
        projectRevision,
        context: input.context,
        result: input.result,
        actionLabels: confirmationDescription.actionLabels,
        protectedTargetIds: confirmationDescription.protectedUnchanged.map((item) => item.id),
    });
}

export async function executePromptChatPlanActions(
    input: ExecutePromptChatPlanActionsInput
): Promise<AgentApplyReceipt | undefined> {
    const {
        request,
        admission,
        aborter,
        releaseStop,
        state,
        context,
        result,
        projectRevision,
        refinement,
        interactionMode,
    } = input;
    const assistantMessageId = announcePromptChatActionExecution(request, admission, state);
    const confirmationDescription = describePromptChatConfirmation(request, result, context, refinement);
    const protectionFacts = collectPromptChatProtectionFacts(result, refinement, confirmationDescription);
    const materializedPlan = materializePromptChatActions({
        request,
        admission,
        assistantMessageId,
        confirmationDescription,
        interactionMode,
        projectRevision,
        context,
        result,
    });
    if (materializedPlan.status === 'terminal') {
        await materializedPlan.completion;
        return undefined;
    }
    const { commandGroup, compiledActionExecution, parsedCommandBatch } = materializedPlan;
    if (interactionMode === 'preview') {
        await executePromptChatPreview({
            admission,
            aborter,
            state,
            result,
            projectRevision,
            assistantMessageId,
            confirmationDescription,
            compiledActionExecution,
            parsedCommandBatch,
        });
        return undefined;
    }
    if (compiledActionExecution.requiresConfirmation) {
        // A refinement always reaches here requiring confirmation: the planner carries `refines` only
        // beside `requiresConfirmation`, which escalates the risk policy to `confirm` in every mode that
        // compiles a batch for approval, and preview and plan refuse a refinement before this point.
        await completePromptChatConfirmation({
            request,
            admission,
            releaseStop,
            context,
            result,
            projectRevision,
            assistantMessageId,
            confirmationDescription,
            protectionFacts,
            commandGroup,
            compiledActionExecution,
            parsedCommandBatch,
            refinement,
        });
        return undefined;
    }
    return executePromptChatImmediateActions({
        request,
        admission,
        aborter,
        scheduleNextBatch: input.scheduleNextBatch,
        state,
        context,
        result,
        projectRevision,
        assistantMessageId,
        commandGroup,
        compiledActionExecution,
        parsedCommandBatch,
    });
}
