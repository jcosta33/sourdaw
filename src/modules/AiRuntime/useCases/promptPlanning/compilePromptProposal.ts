import { doesProductionBriefAllowActionBatch } from '#/modules/Project/useCases';

import { type IntentResult } from '../../models/IntentResult';
import { MAX_LLM_ACTIONS_PER_BATCH } from '../../models/LlmActionLimits';
import { type ChatHandOffReason } from '../../models/PlanningOutcome';
import { type RetainedCompilation } from '../../models/RetainedCompilation';
import {
    isWorkflowCapabilityId,
    WORKFLOW_CAPABILITY_TOOL_NAME,
    WORKFLOW_METRIC_CAPABILITY_IDS,
    type WorkflowCapabilityId,
} from '../../models/WorkflowCapability';
import { getPendingActionConfirmation } from '../../stores/pendingActionConfirmationStore';
import { type ToolCallResult } from '../../transformers/toolCallParser';
import { validateRefinedProposalActions } from '../../validators/admitProposalRefinement';
import { bridgeStemImportPlan } from '../agentReference/bridgeStemImportPlan';
import { proposalCommandShape } from '../agentReference/proposalCommandShape';
import { readStoredCardRemoval } from '../agentReference/readStoredCardRemoval';
import { COMMAND_BATCH_PROPOSAL_TOOL_NAME } from '../agentToolCatalog';
import { type ArbitraryCommandListCompilation, compileArbitraryCommandList } from '../compileArbitraryCommandList';
import { getCompiledTransformTargetIds } from '../getCompiledTransformTargetIds';
import { materializeTransformToolCalls } from '../materializeTransformToolCalls';
import { metricGoalStateCodec } from '../metricGoalStateCodec';
import { splitCompiledCommandList } from '../splitCompiledCommandList';
import { validateActions } from '../validateActions';

import { expandCatalogProposals } from './expandPromptCatalogProposals';

import type { PromptPlanningCompilation, PromptPlanningProposal, PromptPlanningRun } from './promptPlanningTypes';

function isUnknownArray(value: unknown): value is unknown[] {
    return Array.isArray(value);
}

/**
 * The rejected fragment a correction attempt gets to see. Provider-authored
 * content stays bounded here; the context labels it untrusted where it is
 * serialized.
 */
const MAX_REJECTED_FRAGMENT_LENGTH = 512;

const UNREADABLE_VERIFICATION_RECORD =
    "This proposal's verification record can no longer be read; start a fresh request.";

function stringifyUnknownValue(value: unknown): string | undefined {
    return JSON.stringify(value);
}

/* oxlint-disable sourdaw-craft/no-silent-catch -- A provider-authored rejection fragment is optional; if serialization fails, the refusal proceeds without that optional quote. */
function boundedProviderFragment(value: unknown): string | undefined {
    try {
        const serialized = stringifyUnknownValue(value);
        return serialized === undefined ? undefined : serialized.slice(0, MAX_REJECTED_FRAGMENT_LENGTH);
    } catch {
        return undefined;
    }
}
/* oxlint-enable sourdaw-craft/no-silent-catch */

type AcceptedCompiledList = Extract<ArbitraryCommandListCompilation, { status: 'accepted' }>;

type ScheduledCompiledBatches =
    | { status: 'scheduled'; firstBatch: AcceptedCompiledList; batchSchedule?: IntentResult['batchSchedule'] }
    | { status: 'rejected'; reason: string };

/**
 * A list that expands past one batch runs as successive batches, each approved on its own. This
 * planning turn carries the first; the rest are kept serialized on the result until the run proposes
 * them. A list that fits one batch passes through untouched. Only a plain structured list can be
 * split: an adopted transform, recipe or measured preview, or a specialized workflow or other request
 * beside the list, describes one batch and is refused rather than cut apart.
 */
function scheduleCompiledBatches(input: {
    compiledList: AcceptedCompiledList;
    selectedCompilations: readonly RetainedCompilation[];
    providerProposal: IntentResult['providerProposal'] | null;
}): ScheduledCompiledBatches {
    const evidence = input.compiledList.compilerEvidence;
    let serializedProviderProposal: string | null = null;
    if (input.providerProposal !== null && input.providerProposal !== undefined) {
        serializedProviderProposal = JSON.stringify(input.providerProposal);
    }
    if (evidence === undefined || evidence.commands.length <= MAX_LLM_ACTIONS_PER_BATCH) {
        return { status: 'scheduled', firstBatch: input.compiledList };
    }
    if (input.selectedCompilations.length > 0) {
        return {
            status: 'rejected',
            reason: 'An adopted transform, recipe or measured preview cannot run as successive batches.',
        };
    }
    if (input.compiledList.calls.some((call) => call.name !== COMMAND_BATCH_PROPOSAL_TOOL_NAME)) {
        return {
            status: 'rejected',
            reason: 'A list larger than one batch cannot share its turn with a specialized workflow or another request.',
        };
    }
    const split = splitCompiledCommandList({
        evidence,
        maxCommandsPerBatch: MAX_LLM_ACTIONS_PER_BATCH,
        setSelectors: input.compiledList.setSelectors,
    });
    if (split.status === 'rejected') {
        return split;
    }
    const first = split.slices[0];
    if (first === undefined) {
        return { status: 'rejected', reason: 'The command list could not be divided into batches.' };
    }
    return {
        status: 'scheduled',
        firstBatch: {
            ...input.compiledList,
            compilerEvidence: first,
            calls: input.compiledList.calls.map((call) => ({
                name: call.name,
                arguments: { plan: call.arguments.plan, commands: structuredClone(first.commands) },
            })),
        },
        batchSchedule: {
            schemaVersion: 1,
            kind: 'bulk-set',
            scheduleId: `batch-schedule-${crypto.randomUUID()}`,
            position: 1,
            total: split.slices.length,
            totalCommands: evidence.commands.length,
            serializedProviderProposal,
            slices: split.slices.map((slice, index) => ({
                position: index + 1,
                commandCount: slice.commands.length,
                targetIds: [...slice.providerKnownTargetIds],
                serializedSlice: JSON.stringify(slice),
            })),
        },
    };
}

function createChatHandOffResult(prompt: string, reason: ChatHandOffReason): IntentResult {
    return {
        actions: [],
        rawText: prompt,
        requiresConfirmation: false,
        planningOutcome: { kind: 'chat-hand-off', reason },
    };
}

type CompiledProposalBatch = {
    compiledList: AcceptedCompiledList;
    firstBatch: AcceptedCompiledList;
    batchSchedule: IntentResult['batchSchedule'];
};

type ResolvedWorkflowSelection = {
    toolCalls: ToolCallResult[];
    workflowCapabilityId: WorkflowCapabilityId | undefined;
};

function rejectedPromptResult(input: {
    prompt: string;
    proposal: PromptPlanningProposal;
    creativeAuthority?: PromptPlanningProposal['creativeAuthority'];
    reason: string;
    evidence?: IntentResult['rejectionEvidence'];
}): IntentResult {
    const result: IntentResult = {
        actions: [],
        rawText: input.prompt,
        requiresConfirmation: false,
        ...input.proposal.applicationToolReceiptFields,
    };
    if (input.creativeAuthority !== undefined) {
        result.creativeAuthority = input.creativeAuthority;
    }
    result.rejectionReason = input.reason;
    if (input.evidence !== undefined) {
        result.rejectionEvidence = input.evidence;
    }
    return result;
}

function compiledListRejectionEvidence(
    compiledList: Extract<ArbitraryCommandListCompilation, { status: 'rejected' }>,
    toolCalls: readonly ToolCallResult[]
): NonNullable<IntentResult['rejectionEvidence']> {
    const evidence: NonNullable<IntentResult['rejectionEvidence']> = {
        kind: compiledList.detail?.kind ?? 'schema',
        reason: compiledList.reason,
    };
    if (compiledList.detail !== undefined) {
        evidence.itemId = compiledList.detail.itemId;
        evidence.candidateIds = compiledList.detail.candidateIds;
        evidence.resolution = {
            resolvedCount: compiledList.detail.resolvedCount,
            expectedCount: compiledList.detail.expectedCount,
        };
    }
    evidence.rejectedFragment = boundedProviderFragment(toolCalls);
    return evidence;
}

function compileOrdinaryCommandList(
    run: PromptPlanningRun,
    proposal: PromptPlanningProposal
): IntentResult | CompiledProposalBatch {
    const { prompt, context, projectRevision, chatHandOff } = run.input;
    const planningOutcome = proposal.outcome;
    const { proposedBatch, refinement, selectedCompilations, providerProposal, creativeAuthority } = proposal;
    const ordinaryProposalCalls = planningOutcome.toolCalls.map((call) => {
        if (call !== proposedBatch) {
            return call;
        }
        const argumentsWithoutReferences = Object.fromEntries(
            Object.entries(call.arguments).filter(([key]) => key !== 'compiledCallIds' && key !== 'refines')
        );
        return { ...call, arguments: argumentsWithoutReferences };
    });
    const compileInput: Parameters<typeof compileArbitraryCommandList>[0] = {
        calls: ordinaryProposalCalls,
        context,
        revision: projectRevision ?? '',
        musicalReadProof: refinement.status === 'refines' ? undefined : planningOutcome.musicalReadProof,
    };
    if (creativeAuthority !== undefined) {
        compileInput.creativeAuthority = creativeAuthority;
    }
    const compiledList = compileArbitraryCommandList(compileInput);
    if (compiledList.status === 'rejected') {
        return rejectedPromptResult({
            prompt,
            proposal,
            creativeAuthority,
            reason: `Provider action rejected: ${compiledList.reason}`,
            evidence: compiledListRejectionEvidence(compiledList, planningOutcome.toolCalls),
        });
    }
    const scheduled = scheduleCompiledBatches({ compiledList, selectedCompilations, providerProposal });
    if (scheduled.status === 'rejected') {
        return rejectedPromptResult({
            prompt,
            proposal,
            creativeAuthority,
            reason: `Provider action rejected: ${scheduled.reason}`,
        });
    }
    if (scheduled.batchSchedule !== undefined && chatHandOff === true) {
        return createChatHandOffResult(prompt, 'scheduled-batches');
    }
    return { compiledList, firstBatch: scheduled.firstBatch, batchSchedule: scheduled.batchSchedule };
}

function readSelectableWorkflowCapability(call: ToolCallResult): WorkflowCapabilityId | null {
    const keys = Object.keys(call.arguments);
    const capabilityId = call.arguments.capabilityId;
    if (
        keys.length !== 1 ||
        keys[0] !== 'capabilityId' ||
        !isWorkflowCapabilityId(capabilityId) ||
        WORKFLOW_METRIC_CAPABILITY_IDS.some((id) => id === capabilityId)
    ) {
        return null;
    }
    return capabilityId;
}

function resolveWorkflowSelection(input: {
    providerToolCalls: ToolCallResult[];
    admittedWorkflow: PromptPlanningRun['prepared']['authorities']['admittedWorkflow'];
    prompt: string;
    proposal: PromptPlanningProposal;
}): IntentResult | ResolvedWorkflowSelection {
    const { providerToolCalls, admittedWorkflow, prompt, proposal } = input;
    const { creativeAuthority } = proposal;
    const workflowSelectionCalls = providerToolCalls.filter((call) => call.name === WORKFLOW_CAPABILITY_TOOL_NAME);
    if (workflowSelectionCalls.length > 1) {
        return rejectedPromptResult({
            prompt,
            proposal,
            creativeAuthority,
            reason: 'Provider selected more than one specialized workflow.',
        });
    }
    let workflowCapabilityId = admittedWorkflow?.capabilityId;
    const workflowSelectionCall = workflowSelectionCalls[0];
    if (workflowSelectionCall) {
        if (admittedWorkflow !== undefined) {
            return rejectedPromptResult({
                prompt,
                proposal,
                reason: 'An admitted workflow cannot be selected again or replaced.',
            });
        }
        if (providerToolCalls[0] !== workflowSelectionCall) {
            return rejectedPromptResult({
                prompt,
                proposal,
                creativeAuthority,
                reason: 'Provider must select a specialized workflow before proposing its actions.',
            });
        }
        const capabilityId = readSelectableWorkflowCapability(workflowSelectionCall);
        if (capabilityId === null) {
            return rejectedPromptResult({
                prompt,
                proposal,
                creativeAuthority,
                reason: 'Provider selected an unavailable specialized workflow.',
            });
        }
        workflowCapabilityId = capabilityId;
    }
    const toolCalls = providerToolCalls.filter((call) => call.name !== WORKFLOW_CAPABILITY_TOOL_NAME);
    return { toolCalls, workflowCapabilityId };
}

function validateStemImportRefinement(
    run: PromptPlanningRun,
    proposal: PromptPlanningProposal,
    action: Extract<ReturnType<typeof bridgeStemImportPlan>, { status: 'accepted' }>['action']
): IntentResult | null {
    if (proposal.refinement.status !== 'refines') {
        return null;
    }
    const { prompt, context } = run.input;
    const pending = getPendingActionConfirmation(proposal.refinement.confirmationId);
    const validation: Parameters<typeof validateRefinedProposalActions>[0] = {
        pendingActions: pending?.status === 'proposed' ? pending.approvalSnapshot.actions : null,
        actions: [action],
        prompt,
        context,
        createdObject: proposalCommandShape.createdObject,
        readRemoval: readStoredCardRemoval,
    };
    if (proposal.refinedProtections !== undefined) {
        validation.protection = {
            facts: proposal.refinedProtections,
            readTouchedObjectIds: (type, payload) => proposalCommandShape.touchedObjectIds(type, payload, context),
            readControlOwnerIds: (type, payload) => proposalCommandShape.controlOwnerIds(type, payload, context),
            readControlOperations: (type, payload, trackId) =>
                proposalCommandShape.controlOperations(type, payload, context, trackId),
        };
    }
    const preservation = validateRefinedProposalActions(validation);
    if (preservation.status === 'refused') {
        return rejectedPromptResult({
            prompt,
            proposal,
            reason: `Provider action rejected: ${preservation.reason}`,
        });
    }
    return null;
}

function compileStemImportWithoutScope(
    prompt: string,
    proposal: PromptPlanningProposal,
    toolCalls: readonly ToolCallResult[]
): IntentResult {
    const { creativeAuthority } = proposal;
    if (toolCalls.length > 0) {
        return rejectedPromptResult({
            prompt,
            proposal,
            creativeAuthority,
            reason: 'Stem files must be selected before the provider can plan their import.',
        });
    }
    const result: IntentResult = {
        actions: [],
        rawText: prompt,
        requiresConfirmation: false,
        ...proposal.applicationToolReceiptFields,
    };
    if (creativeAuthority !== undefined) {
        result.creativeAuthority = creativeAuthority;
    }
    result.preparationRequest = 'stem-import';
    return result;
}

function compileStemImportProposal(input: {
    run: PromptPlanningRun;
    proposal: PromptPlanningProposal;
    toolCalls: ToolCallResult[];
    workflowCapabilityId: WorkflowCapabilityId;
}): IntentResult {
    const { run, proposal, toolCalls, workflowCapabilityId } = input;
    const { prompt, stemImportScope } = run.input;
    const { providerProposal, creativeAuthority } = proposal;
    if (stemImportScope === undefined) {
        return compileStemImportWithoutScope(prompt, proposal, toolCalls);
    }
    const stemImport = bridgeStemImportPlan(toolCalls, stemImportScope);
    if (stemImport.status === 'rejected') {
        return rejectedPromptResult({
            prompt,
            proposal,
            creativeAuthority,
            reason: `Provider action rejected: importStemSet: ${stemImport.reason}`,
        });
    }
    if (validateActions([stemImport.providerAction]).length !== 1) {
        return rejectedPromptResult({
            prompt,
            proposal,
            creativeAuthority,
            reason: 'Provider action failed runtime validation: importStemSet',
        });
    }
    if (!doesProductionBriefAllowActionBatch([stemImport.action])) {
        return rejectedPromptResult({
            prompt,
            proposal,
            creativeAuthority,
            reason: 'Provider action conflicts with locked production intent.',
        });
    }
    const preservation = validateStemImportRefinement(run, proposal, stemImport.action);
    if (preservation !== null) {
        return preservation;
    }
    const stemMetricGoalState = proposal.serializeMetricGoalState([stemImport.action]);
    if (metricGoalStateCodec(stemMetricGoalState) === null) {
        return rejectedPromptResult({
            prompt,
            proposal,
            creativeAuthority,
            reason: UNREADABLE_VERIFICATION_RECORD,
        });
    }
    const result: IntentResult = {
        metricGoalState: stemMetricGoalState,
        actions: [stemImport.action],
        rawText: prompt,
        ...proposal.refinementFields,
        requiresConfirmation: true,
        ...proposal.applicationToolReceiptFields,
    };
    if (creativeAuthority !== undefined) {
        result.creativeAuthority = creativeAuthority;
    }
    result.executionMode = 'atomic';
    result.workflowCapabilityId = workflowCapabilityId;
    if (providerProposal !== null) {
        result.providerProposal = providerProposal;
    }
    return result;
}

function prepareCompiledToolCalls(
    run: PromptPlanningRun,
    proposal: PromptPlanningProposal,
    batch: CompiledProposalBatch
): IntentResult | PromptPlanningCompilation {
    const { prompt, context } = run.input;
    const { providerProposal, selectedCompilations, creativeAuthority } = proposal;
    const { firstBatch } = batch;
    const transformCommands = materializeTransformToolCalls(selectedCompilations);
    const transformTargetIds = getCompiledTransformTargetIds(transformCommands, context);
    const combinedProposalCalls = firstBatch.calls.map((call) => {
        if (call.name !== COMMAND_BATCH_PROPOSAL_TOOL_NAME || transformCommands.length === 0) {
            return call;
        }
        const commands: unknown = call.arguments.commands;
        if (!isUnknownArray(commands)) {
            return call;
        }
        return { ...call, arguments: { ...call.arguments, commands: [...transformCommands, ...commands] } };
    });
    const expandedProposal = expandCatalogProposals(combinedProposalCalls);
    if (expandedProposal.status === 'invalid') {
        return rejectedPromptResult({
            prompt,
            proposal,
            creativeAuthority,
            reason: `Provider action rejected: ${expandedProposal.reason}`,
            evidence: {
                kind: 'schema',
                reason: expandedProposal.reason,
                rejectedFragment: boundedProviderFragment(providerProposal),
            },
        });
    }
    const selection = resolveWorkflowSelection({
        providerToolCalls: expandedProposal.calls,
        admittedWorkflow: run.prepared.authorities.admittedWorkflow,
        prompt,
        proposal,
    });
    if ('actions' in selection) {
        return selection;
    }
    if (selection.workflowCapabilityId === 'stem-import-starting-mix') {
        return compileStemImportProposal({
            run,
            proposal,
            toolCalls: selection.toolCalls,
            workflowCapabilityId: selection.workflowCapabilityId,
        });
    }
    return {
        toolCalls: selection.toolCalls,
        firstBatch: batch.firstBatch,
        batchSchedule: batch.batchSchedule,
        compiledList: batch.compiledList,
        workflowCapabilityId: selection.workflowCapabilityId,
        transformCommands,
        transformTargetIds,
    };
}

export function compilePromptProposal(
    run: PromptPlanningRun,
    proposal: PromptPlanningProposal
): IntentResult | PromptPlanningCompilation {
    const batch = compileOrdinaryCommandList(run, proposal);
    if ('actions' in batch) {
        return batch;
    }
    return prepareCompiledToolCalls(run, proposal, batch);
}
