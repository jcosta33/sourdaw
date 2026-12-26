import { acceptsSidechainInput } from '#/modules/AudioEngine/useCases';
import { createPunchRegionPatch } from '#/modules/Transport/useCases';
import { isRecord } from '#/utils/structuralEquality';

import { type ActionCommandGraph } from '../models/ActionCommandGraph';
import { type CreativeRequestAuthority } from '../models/CreativeInterpretation';
import { MAX_LLM_ACTIONS_PER_BATCH } from '../models/LlmActionLimits';
import { type WorkflowNativeLiteralUse } from '../models/MetricGoalAdmission';
import { type ProjectContext } from '../models/ProjectContext';
import { type ProposalProtectionFacts } from '../models/ProposalGroundingBasis';
import { type RetainedCommandSet } from '../models/RetainedCompilation';
import { SEMANTIC_COMMAND_LIST_MAX_CREATIONS } from '../models/SemanticCommandList';
import { type WorkflowCapabilityId } from '../models/WorkflowCapability';
import {
    bridgeLlmToolCalls,
    type LlmActionBridgeResult,
    type LlmActionRejection,
    type MarkerPlanningSignature,
    type SectionPlanningSignature,
} from '../transformers/llmActionBridge';
import { type ToolCallResult } from '../transformers/toolCallParser';

import { type BatchLocalActionIdentity } from './batchBindings/BatchLocalActionIdentity';
import { PROJECT_OBJECT_CREATING_COMMANDS } from './batchBindings/batchLocalBindingProducers';
import { batchLocalCreationBindings, type BatchLocalCreationBinding } from './batchBindings/batchLocalCreationBindings';
import { batchValidationHelpers } from './batchBindings/batchValidationHelpers';
import { getSpentCreationBudgetReason } from './batchBindings/creativeAuthorityReasons';
import { getCompilerSidechainRouteDeviceAdmissions } from './batchBindings/getCompilerSidechainRouteDeviceAdmissions';
import { timelineEditPorts } from './batchBindings/timelineEditPorts';
import { bridgeLlmCommandBatchValidation } from './bridgeLlmCommandBatchValidation';
import { type ArbitraryCommandListEvidence } from './compileArbitraryCommandList';
import { proposalProtection } from './proposalShape/proposalProtection';
import { type CompilerResolvedTargetOverride } from './validateArbitraryCommandListEvidence';
import {
    bridgeSpecializedWorkflowPlan,
    type SpecializedWorkflowScopes,
} from './workflowScopes/bridgeSpecializedWorkflowPlan';

const {
    collect: collectBatchLocalCreationBindings,
    resolveReference: resolveBatchLocalCreationReference,
    strip: stripBatchLocalBinding,
    toActionIdentity: toBatchLocalActionIdentity,
} = batchLocalCreationBindings;

const { countPlannedTrackCreations, getAuthorityTrackCreationBudget } = batchValidationHelpers;

export type BridgeLlmCommandBatchInput = {
    calls: readonly ToolCallResult[];
    context: ProjectContext;
    markerSignatures?: readonly MarkerPlanningSignature[];
    sectionSignatures?: readonly SectionPlanningSignature[];
    compilerEvidence?: ArbitraryCommandListEvidence;
    transformProof?: {
        revision: string;
        creativeAuthorityId: string | null;
        compilations: readonly RetainedCommandSet[];
    };
    projectRevision?: string;
    workflowCapabilityId?: WorkflowCapabilityId;
    creativeAuthority?: CreativeRequestAuthority;
    midiNoteEditClipId?: string;
    protectionFacts?: ProposalProtectionFacts;
};

export type BridgeLlmCommandBatchResult = LlmActionBridgeResult &
    SpecializedWorkflowScopes & {
        nativeLiteralUses?: WorkflowNativeLiteralUse[];
        appOwnedRenderTailSeconds?: number;
        batchLocalActionIdentities?: BatchLocalActionIdentity[];
        actionCommandGraph?: ActionCommandGraph;
        providerKnownTargetIds?: string[];
    };

function rejection(index: number, name: string, reason: string): LlmActionRejection {
    return { index, name, reason };
}

function collectAllowedAuthorityTrackIds(
    creativeAuthority: CreativeRequestAuthority,
    declaredBindings: ReadonlyMap<string, BatchLocalCreationBinding>
): Set<string> {
    const allowedTrackIds = new Set<string>();
    for (const target of creativeAuthority.targets) {
        for (const id of target.objectIds) {
            allowedTrackIds.add(id);
        }
        if (target.parentTrackId !== null) {
            allowedTrackIds.add(target.parentTrackId);
        }
    }
    for (const binding of declaredBindings.values()) {
        allowedTrackIds.add(binding.createdId);
    }
    return allowedTrackIds;
}

function validateCreativeAuthorityScope(
    calls: readonly ToolCallResult[],
    creativeAuthority: CreativeRequestAuthority | undefined,
    declaredBindings: ReadonlyMap<string, BatchLocalCreationBinding>
): LlmActionRejection[] {
    if (creativeAuthority === undefined) {
        return [];
    }
    if (creativeAuthority.mode === 'read-only') {
        return calls.map((call, index) =>
            rejection(index, call.name, 'Creative authority is read-only and admits no writing command')
        );
    }
    if (creativeAuthority.mode !== 'edit' || creativeAuthority.targets.length === 0) {
        return [];
    }
    const allowedTrackIds = collectAllowedAuthorityTrackIds(creativeAuthority, declaredBindings);
    const rejections: LlmActionRejection[] = [];
    for (const [index, call] of calls.entries()) {
        const trackId = call.arguments.trackId;
        if (typeof trackId === 'string' && !trackId.startsWith('$') && !allowedTrackIds.has(trackId)) {
            rejections.push(rejection(index, call.name, `Creative authority does not cover the track ${trackId}`));
        }
    }
    return rejections;
}

function validateCreationBudgets(
    calls: readonly ToolCallResult[],
    creativeAuthority: CreativeRequestAuthority | undefined
): LlmActionRejection | null {
    const creationCount = calls.filter((call) => PROJECT_OBJECT_CREATING_COMMANDS.has(call.name)).length;
    if (creationCount > SEMANTIC_COMMAND_LIST_MAX_CREATIONS) {
        return rejection(
            0,
            '<batch>',
            `Batch cannot create more than ${String(SEMANTIC_COMMAND_LIST_MAX_CREATIONS)} project objects`
        );
    }
    const trackBudget = getAuthorityTrackCreationBudget(creativeAuthority);
    if (trackBudget !== null && countPlannedTrackCreations(calls) > trackBudget) {
        return rejection(0, '<batch>', getSpentCreationBudgetReason('track', trackBudget));
    }
    return null;
}

function resolveBatchLocalArgumentValue(input: {
    value: unknown;
    callIndex: number;
    visibleBindings: ReadonlyMap<string, BatchLocalCreationBinding>;
    declaredBindings: ReadonlyMap<string, BatchLocalCreationBinding>;
}): { status: 'ok'; value: unknown; producerIndex?: number } | { status: 'rejected'; reason: string } {
    const { value, callIndex, visibleBindings, declaredBindings } = input;
    if (typeof value === 'string' && value.startsWith('$')) {
        const resolved = resolveBatchLocalCreationReference(value, callIndex, visibleBindings, declaredBindings);
        if (resolved.status === 'rejected') {
            return resolved;
        }
        if (resolved.status === 'resolved') {
            return { status: 'ok', value: resolved.binding.createdId, producerIndex: resolved.binding.callIndex };
        }
    }
    if (Array.isArray(value)) {
        const nextValues: unknown[] = [];
        for (const item of value) {
            if (typeof item === 'string' && item.startsWith('$')) {
                const resolved = resolveBatchLocalCreationReference(item, callIndex, visibleBindings, declaredBindings);
                if (resolved.status === 'rejected') {
                    return resolved;
                }
                if (resolved.status === 'resolved') {
                    nextValues.push(resolved.binding.createdId);
                    continue;
                }
            }
            nextValues.push(item);
        }
        return { status: 'ok', value: nextValues };
    }
    return { status: 'ok', value };
}

function collectArrayBindingDependencies(
    value: readonly unknown[],
    visibleBindings: ReadonlyMap<string, BatchLocalCreationBinding>,
    dependencies: Set<number>
): void {
    for (const item of value) {
        if (typeof item !== 'string' || !item.startsWith('$')) {
            continue;
        }
        const binding = visibleBindings.get(item.slice(1));
        if (binding !== undefined) {
            dependencies.add(binding.callIndex);
        }
    }
}

function resolveCallBindings(input: {
    call: ToolCallResult;
    callIndex: number;
    visibleBindings: ReadonlyMap<string, BatchLocalCreationBinding>;
    declaredBindings: ReadonlyMap<string, BatchLocalCreationBinding>;
}):
    | { status: 'ok'; call: ToolCallResult; dependencies: number[] }
    | { status: 'rejected'; rejection: LlmActionRejection } {
    const stripped = stripBatchLocalBinding(input.call);
    const resolvedArguments: Record<string, unknown> = {};
    const dependencies = new Set<number>();
    for (const [key, value] of Object.entries(stripped.arguments)) {
        const resolved = resolveBatchLocalArgumentValue({
            value,
            callIndex: input.callIndex,
            visibleBindings: input.visibleBindings,
            declaredBindings: input.declaredBindings,
        });
        if (resolved.status === 'rejected') {
            return { status: 'rejected', rejection: rejection(input.callIndex, input.call.name, resolved.reason) };
        }
        resolvedArguments[key] = resolved.value;
        if (resolved.producerIndex !== undefined) {
            dependencies.add(resolved.producerIndex);
        }
        if (Array.isArray(value)) {
            collectArrayBindingDependencies(value, input.visibleBindings, dependencies);
        }
    }
    return {
        status: 'ok',
        call: { name: stripped.name, arguments: resolvedArguments },
        dependencies: [...dependencies].toSorted((left, right) => left - right),
    };
}

function groundAndValidateCalls(input: {
    effectiveCalls: readonly ToolCallResult[];
    context: ProjectContext;
    bindingsByName: ReadonlyMap<string, BatchLocalCreationBinding>;
    bindingsByCallIndex: ReadonlyMap<number, BatchLocalCreationBinding>;
    midiNoteEditClipId: string | undefined;
    transformDependencyMap: ReadonlyMap<number, number[]>;
}):
    | { status: 'rejected'; rejections: LlmActionRejection[] }
    | {
          status: 'ok';
          groundedCalls: ToolCallResult[];
          prospectiveContext: ProjectContext;
          dependenciesByActionIndex: number[][];
      } {
    const visibleBindings = new Map<string, BatchLocalCreationBinding>();
    let prospectiveContext = input.context;
    const groundedCalls: ToolCallResult[] = [];
    const dependenciesByActionIndex: number[][] = [];
    const validationRejections: LlmActionRejection[] = [];

    for (const [callIndex, call] of input.effectiveCalls.entries()) {
        if (!isRecord(call.arguments)) {
            validationRejections.push(rejection(callIndex, call.name, 'Expected command arguments object'));
            continue;
        }
        const resolved = resolveCallBindings({
            call,
            callIndex,
            visibleBindings,
            declaredBindings: input.bindingsByName,
        });
        if (resolved.status === 'rejected') {
            validationRejections.push(resolved.rejection);
            continue;
        }
        const callRejection = bridgeLlmCommandBatchValidation.validateCallTargetsAndBounds({
            call: resolved.call,
            callIndex,
            context: prospectiveContext,
            midiNoteEditClipId: input.midiNoteEditClipId,
            visibleBindings,
        });
        if (callRejection !== null) {
            validationRejections.push(callRejection);
            continue;
        }
        groundedCalls.push(resolved.call);
        const mergedDeps = new Set<number>(resolved.dependencies);
        const transformDeps = input.transformDependencyMap.get(callIndex);
        if (transformDeps !== undefined) {
            for (const dep of transformDeps) {
                mergedDeps.add(dep);
            }
        }
        dependenciesByActionIndex.push([...mergedDeps].toSorted((left, right) => left - right));
        const declared = input.bindingsByCallIndex.get(callIndex);
        if (declared !== undefined) {
            visibleBindings.set(declared.binding, declared);
            prospectiveContext = bridgeLlmCommandBatchValidation.projectBindingIntoContext(
                prospectiveContext,
                declared,
                resolved.call
            );
        }
    }

    if (validationRejections.length > 0) {
        return { status: 'rejected', rejections: validationRejections };
    }
    return { status: 'ok', groundedCalls, prospectiveContext, dependenciesByActionIndex };
}

function checkBridgedGraphAndProtections(input: {
    batchInput: BridgeLlmCommandBatchInput;
    effectiveCalls: readonly ToolCallResult[];
    bridgedActions: readonly LlmActionBridgeResult['actions'][number][];
    compilerActionCommandGraph: ActionCommandGraph | undefined;
}): LlmActionRejection | null {
    const { batchInput, effectiveCalls, bridgedActions, compilerActionCommandGraph } = input;
    if (
        compilerActionCommandGraph !== undefined &&
        (bridgedActions.length !== compilerActionCommandGraph.dependenciesByActionIndex.length ||
            bridgedActions.some((action, index) => action.type !== effectiveCalls[index]?.name))
    ) {
        return rejection(0, '<batch>', 'Compiler action graph no longer matches the bridged command batch');
    }
    if (batchInput.protectionFacts !== undefined) {
        const changed = proposalProtection.findChange(bridgedActions, batchInput.protectionFacts, batchInput.context);
        if (changed !== null) {
            return rejection(
                0,
                '<batch>',
                `Proposal changes protected "${changed.name}" (${changed.id}), which must remain unchanged`
            );
        }
    }
    return null;
}

function finalizeBridgedBatch(input: {
    batchInput: BridgeLlmCommandBatchInput;
    effectiveCalls: readonly ToolCallResult[];
    groundedCalls: readonly ToolCallResult[];
    prospectiveContext: ProjectContext;
    dependenciesByActionIndex: number[][];
    bindingsByName: ReadonlyMap<string, BatchLocalCreationBinding>;
    bindingsByCallIndex: ReadonlyMap<number, BatchLocalCreationBinding>;
    compilerActionCommandGraph: ActionCommandGraph | undefined;
    compilerTargetOverridesByCallIndex: ReadonlyMap<number, readonly CompilerResolvedTargetOverride[]> | undefined;
    transformDependencyMap: ReadonlyMap<number, number[]>;
    workflowScopes: SpecializedWorkflowScopes;
    workflowSidechainAdmissions: ReturnType<typeof getCompilerSidechainRouteDeviceAdmissions>;
}): BridgeLlmCommandBatchResult {
    const { batchInput, effectiveCalls, groundedCalls, prospectiveContext, compilerActionCommandGraph } = input;
    const sidechainRouteDeviceAdmissions = [
        ...input.workflowSidechainAdmissions,
        ...getCompilerSidechainRouteDeviceAdmissions(groundedCalls, input.compilerTargetOverridesByCallIndex),
    ];
    const bridged = bridgeLlmToolCalls({
        acceptsSidechainInput,
        calls: groundedCalls,
        context: prospectiveContext,
        markerSignatures: batchInput.markerSignatures ?? [],
        projectPunchRegion: createPunchRegionPatch,
        sectionSignatures: batchInput.sectionSignatures ?? [],
        sidechainRouteDeviceAdmissions,
        timelineEditPorts,
    });
    if (bridged.rejections.length > 0) {
        return { actions: [], rejections: bridged.rejections };
    }
    const postCheckRejection = checkBridgedGraphAndProtections({
        batchInput,
        effectiveCalls,
        bridgedActions: bridged.actions,
        compilerActionCommandGraph,
    });
    if (postCheckRejection !== null) {
        return { actions: [], rejections: [postCheckRejection] };
    }
    const result: BridgeLlmCommandBatchResult = {
        actions: bridged.actions,
        ...input.workflowScopes,
        rejections: [],
    };
    const hasBindings = input.bindingsByName.size > 0;
    if (hasBindings) {
        result.batchLocalActionIdentities = Array.from(input.bindingsByName.values(), toBatchLocalActionIdentity);
    }
    const hasTransformGraph =
        input.transformDependencyMap.size > 0 ||
        (batchInput.transformProof !== undefined && batchInput.transformProof.compilations.length > 0);
    if (compilerActionCommandGraph !== undefined) {
        result.actionCommandGraph = compilerActionCommandGraph;
    } else if (hasBindings || hasTransformGraph) {
        result.actionCommandGraph = bridgeLlmCommandBatchValidation.buildBindingActionCommandGraph(
            input.bindingsByCallIndex,
            input.dependenciesByActionIndex
        );
    }
    return result;
}

function toExpandedWorkflowResult(
    workflowResult: Extract<ReturnType<typeof bridgeSpecializedWorkflowPlan>, { status: 'expanded' }>
): BridgeLlmCommandBatchResult {
    const result: BridgeLlmCommandBatchResult = {
        actions: workflowResult.actions,
        batchLocalActionIdentities: workflowResult.batchLocalActionIdentities,
        providerKnownTargetIds: workflowResult.providerKnownTargetIds,
        rejections: [],
    };
    if (workflowResult.appOwnedRenderTailSeconds !== undefined) {
        result.appOwnedRenderTailSeconds = workflowResult.appOwnedRenderTailSeconds;
    }
    if (workflowResult.nativeLiteralUses !== undefined) {
        result.nativeLiteralUses = workflowResult.nativeLiteralUses;
    }
    return result;
}

function validateEffectiveBatchAuthorities(input: {
    effectiveCalls: readonly ToolCallResult[];
    context: ProjectContext;
    creativeAuthority: CreativeRequestAuthority | undefined;
}):
    | { status: 'rejected'; rejections: LlmActionRejection[] }
    | {
          status: 'ok';
          bindingsByName: ReadonlyMap<string, BatchLocalCreationBinding>;
          bindingsByCallIndex: ReadonlyMap<number, BatchLocalCreationBinding>;
      } {
    const collectedBindings = collectBatchLocalCreationBindings(input.effectiveCalls, input.context);
    if (collectedBindings.status === 'rejected') {
        return { status: 'rejected', rejections: [collectedBindings.rejection] };
    }
    const authorityRejections = validateCreativeAuthorityScope(
        input.effectiveCalls,
        input.creativeAuthority,
        collectedBindings.bindingsByName
    );
    if (authorityRejections.length > 0) {
        return { status: 'rejected', rejections: authorityRejections };
    }
    const budgetRejection = validateCreationBudgets(input.effectiveCalls, input.creativeAuthority);
    if (budgetRejection !== null) {
        return { status: 'rejected', rejections: [budgetRejection] };
    }
    return {
        status: 'ok',
        bindingsByName: collectedBindings.bindingsByName,
        bindingsByCallIndex: collectedBindings.bindingsByCallIndex,
    };
}

/**
 * Deterministic execution-side command-batch bridge (ADR 0076 Option 1).
 * Validates batch/creation budgets, transform proofs, compiler evidence, `$binding` creation
 * references, target ID existence & capabilities, parameter/automation/clip/MIDI bounds, and
 * structured `protectionFacts` without scraping English prompt text.
 */
export function bridgeLlmCommandBatch(input: BridgeLlmCommandBatchInput): BridgeLlmCommandBatchResult {
    const {
        calls,
        context,
        markerSignatures = [],
        sectionSignatures = [],
        compilerEvidence,
        workflowCapabilityId,
        creativeAuthority,
        midiNoteEditClipId,
    } = input;

    const proofCheck = bridgeLlmCommandBatchValidation.validateBatchProofs(input);
    if (proofCheck.status === 'rejected') {
        return { actions: [], rejections: [proofCheck.rejection] };
    }
    if (calls.length > MAX_LLM_ACTIONS_PER_BATCH) {
        return bridgeLlmToolCalls({
            acceptsSidechainInput,
            calls,
            context,
            markerSignatures,
            projectPunchRegion: createPunchRegionPatch,
            sectionSignatures,
            timelineEditPorts,
        });
    }

    const workflowResult = bridgeSpecializedWorkflowPlan({
        calls,
        context,
        workflowCapabilityId,
        hasCompilerEvidence: compilerEvidence !== undefined,
    });
    if (workflowResult.status === 'rejected') {
        return { actions: [], rejections: [workflowResult.rejection] };
    }
    if (workflowResult.status === 'expanded') {
        return toExpandedWorkflowResult(workflowResult);
    }

    const effectiveCalls = workflowResult.effectiveCalls;
    const authorityCheck = validateEffectiveBatchAuthorities({ effectiveCalls, context, creativeAuthority });
    if (authorityCheck.status === 'rejected') {
        return { actions: [], rejections: authorityCheck.rejections };
    }

    const transformDependencyMap = bridgeLlmCommandBatchValidation.buildTransformDependencyMap(
        input.transformProof?.compilations ?? []
    );
    const validated = groundAndValidateCalls({
        effectiveCalls,
        context,
        bindingsByName: authorityCheck.bindingsByName,
        bindingsByCallIndex: authorityCheck.bindingsByCallIndex,
        midiNoteEditClipId,
        transformDependencyMap,
    });
    if (validated.status === 'rejected') {
        return { actions: [], rejections: validated.rejections };
    }
    return finalizeBridgedBatch({
        batchInput: input,
        effectiveCalls,
        groundedCalls: validated.groundedCalls,
        prospectiveContext: validated.prospectiveContext,
        dependenciesByActionIndex: validated.dependenciesByActionIndex,
        bindingsByName: authorityCheck.bindingsByName,
        bindingsByCallIndex: authorityCheck.bindingsByCallIndex,
        compilerActionCommandGraph: proofCheck.actionCommandGraph,
        compilerTargetOverridesByCallIndex: proofCheck.targetOverridesByCallIndex,
        transformDependencyMap,
        workflowScopes: workflowResult.scopes,
        workflowSidechainAdmissions: workflowResult.sidechainRouteDeviceAdmissions,
    });
}
