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

import { normalizeAgentPlanProposal } from '../../transformers/normalizeAgentPlanProposal';

import { type ToolCallResult } from '../../transformers/toolCallParser';
import { validateRefinedProposalActions } from '../../validators/admitProposalRefinement';

import { bridgeStemImportPlan } from '../agentReference/bridgeStemImportPlan';

import { proposalCommandShape } from '../agentReference/proposalCommandShape';

import { readStoredCardRemoval } from '../agentReference/readStoredCardRemoval';

import {
    ANALYSIS_REQUEST_TOOL_NAME,
    COMMAND_BATCH_PROPOSAL_TOOL_NAME,
    RENDER_REQUEST_TOOL_NAME,
} from '../agentToolCatalog';

import { type ArbitraryCommandListCompilation, compileArbitraryCommandList } from '../compileArbitraryCommandList';

import { getCompiledTransformTargetIds } from '../getCompiledTransformTargetIds';

import { materializeTransformToolCalls } from '../materializeTransformToolCalls';

import { metricGoalStateCodec } from '../metricGoalStateCodec';

import { splitCompiledCommandList } from '../splitCompiledCommandList';
import { validateActions } from '../validateActions';

import type { PromptPlanningCompilation, PromptPlanningProposal, PromptPlanningRun } from './promptPlanningTypes';

function isUnknownArray(value: unknown): value is unknown[] {
    return Array.isArray(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The rejected fragment a correction attempt gets to see. Provider-authored
 * content stays bounded here; the context labels it untrusted where it is
 * serialized.
 */
const MAX_REJECTED_FRAGMENT_LENGTH = 512;

const UNREADABLE_VERIFICATION_RECORD =
    "This proposal's verification record can no longer be read; start a fresh request.";

function boundedProviderFragment(value: unknown): string | undefined {
    try {
        const serialized = JSON.stringify(value);
        return serialized === undefined ? undefined : serialized.slice(0, MAX_REJECTED_FRAGMENT_LENGTH);
    } catch {
        return undefined;
    }
}

function expandCatalogProposals(calls: readonly ToolCallResult[]) {
    const proposals = calls.filter((call) => call.name === COMMAND_BATCH_PROPOSAL_TOOL_NAME);
    if (proposals.length > 1) {
        return { status: 'invalid' as const, reason: 'Provider proposed more than one command batch.' };
    }
    const proposal = proposals[0];
    const expandedByCall = new Map<ToolCallResult, ToolCallResult[]>();
    if (proposal) {
        if (
            Object.keys(proposal.arguments).some((key) => key !== 'commands' && key !== 'plan') ||
            !Array.isArray(proposal.arguments.commands) ||
            (proposal.arguments.plan !== undefined && normalizeAgentPlanProposal(proposal.arguments.plan) === null)
        ) {
            return {
                status: 'invalid' as const,
                reason: 'Provider command batch proposal does not match the strict catalog contract.',
            };
        }
        const commands = proposal.arguments.commands;
        if (commands.length === 0 || commands.length > MAX_LLM_ACTIONS_PER_BATCH) {
            return {
                status: 'invalid' as const,
                reason: 'Provider command batch proposal exceeds the command budget.',
            };
        }
        const expandedCommands: ToolCallResult[] = [];
        for (const command of commands) {
            if (!isRecord(command) || Object.keys(command).some((key) => key !== 'name' && key !== 'arguments')) {
                return {
                    status: 'invalid' as const,
                    reason: 'Provider command batch proposal has an invalid command shape.',
                };
            }
            if (
                typeof command.name !== 'string' ||
                command.name.length === 0 ||
                command.name.length > 128 ||
                !isRecord(command.arguments)
            ) {
                return {
                    status: 'invalid' as const,
                    reason: 'Provider command batch proposal has an invalid command.',
                };
            }
            expandedCommands.push({ name: command.name, arguments: command.arguments });
        }
        expandedByCall.set(proposal, expandedCommands);
    }
    for (const proposalCall of calls) {
        if (proposalCall.name === RENDER_REQUEST_TOOL_NAME) {
            const sectionIds = proposalCall.arguments.sectionIds;
            if (
                Object.keys(proposalCall.arguments).length !== 1 ||
                !Array.isArray(sectionIds) ||
                sectionIds.length === 0 ||
                sectionIds.length > 32 ||
                sectionIds.some(
                    (sectionId) => typeof sectionId !== 'string' || sectionId.length === 0 || sectionId.length > 256
                )
            ) {
                return {
                    status: 'invalid' as const,
                    reason: 'Provider render request does not match the strict catalog contract.',
                };
            }
            expandedByCall.set(proposalCall, [{ name: 'renderProjectSections', arguments: { sectionIds } }]);
            continue;
        }
        if (proposalCall.name !== ANALYSIS_REQUEST_TOOL_NAME) {
            continue;
        }
        if (Object.keys(proposalCall.arguments).length !== 1 || proposalCall.arguments.scope !== 'mix') {
            return {
                status: 'invalid' as const,
                reason: 'Provider analysis request does not match the strict catalog contract.',
            };
        }
        expandedByCall.set(proposalCall, [{ name: 'analyzeMix', arguments: {} }]);
    }
    return {
        status: 'valid' as const,
        calls: calls.flatMap((call) => expandedByCall.get(call) ?? [call]),
    };
}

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
    const first = split.slices[0]!;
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
            serializedProviderProposal:
                input.providerProposal === null || input.providerProposal === undefined
                    ? null
                    : JSON.stringify(input.providerProposal),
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

export function compilePromptProposal(
    run: PromptPlanningRun,
    proposal: PromptPlanningProposal
): IntentResult | PromptPlanningCompilation {
    const { input } = run;
    const { prompt, context, projectRevision, chatHandOff, stemImportScope } = input;
    const planningOutcome = proposal.outcome;
    const {
        providerProposal,
        proposedBatch,
        refinement,
        refinementFields,
        refinedProtections,
        selectedCompilations,
        serializeMetricGoalState,
        creativeAuthority,
    } = proposal;
    const applicationToolReceiptFields = proposal.applicationToolReceiptFields;
    const creativeAuthorityFields = creativeAuthority === undefined ? {} : { creativeAuthority };
    const ordinaryProposalCalls = planningOutcome.toolCalls.map((call) => {
        if (call !== proposedBatch) {
            return call;
        }
        const argumentsWithoutReferences = Object.fromEntries(
            Object.entries(call.arguments).filter(([key]) => key !== 'compiledCallIds' && key !== 'refines')
        );
        return { ...call, arguments: argumentsWithoutReferences };
    });
    const compiledList = compileArbitraryCommandList({
        calls: ordinaryProposalCalls,
        context,
        revision: projectRevision ?? '',
        ...creativeAuthorityFields,
        musicalReadProof: refinement.status === 'refines' ? undefined : planningOutcome.musicalReadProof,
    });
    if (compiledList.status === 'rejected') {
        return {
            actions: [],
            rawText: prompt,
            requiresConfirmation: false,
            ...applicationToolReceiptFields,
            ...creativeAuthorityFields,
            rejectionReason: `Provider action rejected: ${compiledList.reason}`,
            rejectionEvidence: {
                kind: compiledList.detail?.kind ?? 'schema',
                reason: compiledList.reason,
                ...(compiledList.detail
                    ? {
                          itemId: compiledList.detail.itemId,
                          candidateIds: compiledList.detail.candidateIds,
                          resolution: {
                              resolvedCount: compiledList.detail.resolvedCount,
                              expectedCount: compiledList.detail.expectedCount,
                          },
                      }
                    : {}),
                rejectedFragment: boundedProviderFragment(planningOutcome.toolCalls),
            },
        };
    }
    const scheduled = scheduleCompiledBatches({ compiledList, selectedCompilations, providerProposal });
    if (scheduled.status === 'rejected') {
        return {
            actions: [],
            rawText: prompt,
            requiresConfirmation: false,
            ...applicationToolReceiptFields,
            ...creativeAuthorityFields,
            rejectionReason: `Provider action rejected: ${scheduled.reason}`,
        };
    }
    const { firstBatch, batchSchedule } = scheduled;
    // Handed off before the first slice is grounded, so no slice work runs twice.
    if (batchSchedule !== undefined && chatHandOff === true) {
        return createChatHandOffResult(prompt, 'scheduled-batches');
    }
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
        return {
            actions: [],
            rawText: prompt,
            requiresConfirmation: false,
            ...applicationToolReceiptFields,
            ...creativeAuthorityFields,
            rejectionReason: `Provider action rejected: ${expandedProposal.reason}`,
            rejectionEvidence: {
                kind: 'schema',
                reason: expandedProposal.reason,
                rejectedFragment: boundedProviderFragment(providerProposal),
            },
        };
    }
    const providerToolCalls = expandedProposal.calls;
    const workflowSelectionCalls = providerToolCalls.filter((call) => call.name === WORKFLOW_CAPABILITY_TOOL_NAME);
    if (workflowSelectionCalls.length > 1) {
        return {
            actions: [],
            rawText: prompt,
            requiresConfirmation: false,
            ...applicationToolReceiptFields,
            ...creativeAuthorityFields,
            rejectionReason: 'Provider selected more than one specialized workflow.',
        };
    }
    let workflowCapabilityId: WorkflowCapabilityId | undefined =
        run.prepared.authorities.admittedWorkflow?.capabilityId;
    const workflowSelectionCall = workflowSelectionCalls[0];
    if (workflowSelectionCall) {
        if (run.prepared.authorities.admittedWorkflow !== undefined) {
            return {
                actions: [],
                rawText: prompt,
                requiresConfirmation: false,
                ...applicationToolReceiptFields,
                rejectionReason: 'An admitted workflow cannot be selected again or replaced.',
            };
        }
        if (providerToolCalls[0] !== workflowSelectionCall) {
            return {
                actions: [],
                rawText: prompt,
                requiresConfirmation: false,
                ...applicationToolReceiptFields,
                ...creativeAuthorityFields,
                rejectionReason: 'Provider must select a specialized workflow before proposing its actions.',
            };
        }
        const keys = Object.keys(workflowSelectionCall.arguments);
        const capabilityId = workflowSelectionCall.arguments.capabilityId;
        if (
            keys.length !== 1 ||
            keys[0] !== 'capabilityId' ||
            !isWorkflowCapabilityId(capabilityId) ||
            WORKFLOW_METRIC_CAPABILITY_IDS.some((id) => id === capabilityId)
        ) {
            return {
                actions: [],
                rawText: prompt,
                requiresConfirmation: false,
                ...applicationToolReceiptFields,
                ...creativeAuthorityFields,
                rejectionReason: 'Provider selected an unavailable specialized workflow.',
            };
        }
        workflowCapabilityId = capabilityId;
    }
    const toolCalls = providerToolCalls.filter((call) => call.name !== WORKFLOW_CAPABILITY_TOOL_NAME);
    if (workflowCapabilityId === 'stem-import-starting-mix' && !stemImportScope) {
        if (toolCalls.length > 0) {
            return {
                actions: [],
                rawText: prompt,
                requiresConfirmation: false,
                ...applicationToolReceiptFields,
                ...creativeAuthorityFields,
                rejectionReason: 'Stem files must be selected before the provider can plan their import.',
            };
        }
        return {
            actions: [],
            rawText: prompt,
            requiresConfirmation: false,
            ...applicationToolReceiptFields,
            ...creativeAuthorityFields,
            preparationRequest: 'stem-import',
        };
    }
    if (stemImportScope && workflowCapabilityId === 'stem-import-starting-mix') {
        const stemImport = bridgeStemImportPlan(toolCalls, stemImportScope);
        if (stemImport.status === 'rejected') {
            return {
                actions: [],
                rawText: prompt,
                requiresConfirmation: false,
                ...applicationToolReceiptFields,
                ...creativeAuthorityFields,
                rejectionReason: `Provider action rejected: importStemSet: ${stemImport.reason}`,
            };
        }
        if (validateActions([stemImport.providerAction]).length !== 1) {
            return {
                actions: [],
                rawText: prompt,
                requiresConfirmation: false,
                ...applicationToolReceiptFields,
                ...creativeAuthorityFields,
                rejectionReason: 'Provider action failed runtime validation: importStemSet',
            };
        }
        if (!doesProductionBriefAllowActionBatch([stemImport.action])) {
            return {
                actions: [],
                rawText: prompt,
                requiresConfirmation: false,
                ...applicationToolReceiptFields,
                ...creativeAuthorityFields,
                rejectionReason: 'Provider action conflicts with locked production intent.',
            };
        }
        if (refinement.status === 'refines') {
            const pending = getPendingActionConfirmation(refinement.confirmationId);
            const preservation = validateRefinedProposalActions({
                pendingActions: pending?.status === 'proposed' ? pending.approvalSnapshot.actions : null,
                actions: [stemImport.action],
                prompt,
                context,
                createdObject: proposalCommandShape.createdObject,
                readRemoval: readStoredCardRemoval,
                ...(refinedProtections === undefined
                    ? {}
                    : {
                          protection: {
                              facts: refinedProtections,
                              readTouchedObjectIds: (type: string, payload: Readonly<Record<string, unknown>>) =>
                                  proposalCommandShape.touchedObjectIds(type, payload, context),
                              readControlOwnerIds: (type: string, payload: Readonly<Record<string, unknown>>) =>
                                  proposalCommandShape.controlOwnerIds(type, payload, context),
                              readControlOperations: (
                                  type: string,
                                  payload: Readonly<Record<string, unknown>>,
                                  trackId: string
                              ) => proposalCommandShape.controlOperations(type, payload, context, trackId),
                          },
                      }),
            });
            if (preservation.status === 'refused') {
                return {
                    actions: [],
                    rawText: prompt,
                    requiresConfirmation: false,
                    ...applicationToolReceiptFields,
                    rejectionReason: `Provider action rejected: ${preservation.reason}`,
                };
            }
        }
        const stemMetricGoalState = serializeMetricGoalState([stemImport.action]);
        if (metricGoalStateCodec(stemMetricGoalState) === null) {
            return {
                actions: [],
                rawText: prompt,
                requiresConfirmation: false,
                ...applicationToolReceiptFields,
                ...creativeAuthorityFields,
                rejectionReason: UNREADABLE_VERIFICATION_RECORD,
            };
        }
        return {
            metricGoalState: stemMetricGoalState,
            actions: [stemImport.action],
            rawText: prompt,
            ...refinementFields,
            requiresConfirmation: true,
            ...applicationToolReceiptFields,
            ...creativeAuthorityFields,
            executionMode: 'atomic',
            workflowCapabilityId,
            ...(providerProposal === null ? {} : { providerProposal }),
        };
    }

    return {
        toolCalls,
        firstBatch,
        batchSchedule,
        compiledList,
        workflowCapabilityId,
        transformCommands,
        transformTargetIds,
    };
}
