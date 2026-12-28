import { acceptsSidechainInput } from '#/modules/AudioEngine/useCases';
import {
    createYeastProcessorApplicationId,
    isProviderWithheldAppActionType,
    isYeastProcessorActionType,
} from '#/modules/Command/useCases';
import {
    isYeastCommandScalarValue,
    parseYeastCommandArpPattern,
    readYeastCommandGrounding,
    readYeastDeviceControls,
} from '#/modules/Project/useCases';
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
import { validateBridgedAuthorityAndProtections } from './bridgeLlmCommandBatchAuthority';
import { bridgeLlmCommandBatchValidation } from './bridgeLlmCommandBatchValidation';
import { type ArbitraryCommandListEvidence } from './compileArbitraryCommandList';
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

function hasUnresolvedYeastTarget(call: ToolCallResult): boolean {
    if (!isYeastProcessorActionType(call.name)) {
        return false;
    }
    const { deviceId, processorId } = call.arguments;
    return (
        (typeof deviceId === 'string' && deviceId.startsWith('$')) ||
        (typeof processorId === 'string' && processorId.startsWith('$'))
    );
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
        if (hasUnresolvedYeastTarget(call)) {
            validationRejections.push(rejection(callIndex, call.name, 'Yeast device must name an existing rack'));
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
    batchLocalCreatedIds: readonly string[];
}): LlmActionRejection | null {
    const { batchInput, effectiveCalls, bridgedActions, compilerActionCommandGraph, batchLocalCreatedIds } = input;
    if (
        compilerActionCommandGraph !== undefined &&
        (bridgedActions.length !== compilerActionCommandGraph.dependenciesByActionIndex.length ||
            bridgedActions.some((action, index) => action.type !== effectiveCalls[index]?.name))
    ) {
        return rejection(0, '<batch>', 'Compiler action graph no longer matches the bridged command batch');
    }
    return validateBridgedAuthorityAndProtections({
        actions: bridgedActions,
        context: batchInput.context,
        creativeAuthority: batchInput.creativeAuthority,
        protectionFacts: batchInput.protectionFacts,
        batchLocalCreatedIds,
    });
}

function readGroundedYeastRacks(groundedCalls: readonly ToolCallResult[]) {
    const yeastDeviceIds = new Set<string>();
    for (const call of groundedCalls) {
        if (isYeastProcessorActionType(call.name) && typeof call.arguments.deviceId === 'string') {
            yeastDeviceIds.add(call.arguments.deviceId);
        }
    }
    const racks = [];
    for (const deviceId of yeastDeviceIds) {
        const rack = readYeastDeviceControls(deviceId);
        if (!rack) {
            continue;
        }
        const needsGrounding = groundedCalls.some(
            (call) =>
                (call.name === 'removeYeastProcessor' ||
                    call.name === 'setYeastArpPattern' ||
                    call.name === 'setYeastProcessorParam') &&
                call.arguments.deviceId === deviceId
        );
        let grounding;
        if (needsGrounding) {
            grounding = readYeastCommandGrounding(deviceId) ?? undefined;
        }
        racks.push({
            deviceId: rack.deviceId,
            trackId: rack.trackId,
            trackFrozen: rack.trackFrozen,
            processorTypes: rack.processorTypes,
            processors: rack.processors,
            grounding,
        });
    }
    return racks;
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
    const yeastRacks = readGroundedYeastRacks(groundedCalls);
    const bridged = bridgeLlmToolCalls({
        acceptsSidechainInput,
        calls: groundedCalls,
        context: prospectiveContext,
        markerSignatures: batchInput.markerSignatures ?? [],
        projectPunchRegion: createPunchRegionPatch,
        sectionSignatures: batchInput.sectionSignatures ?? [],
        sidechainRouteDeviceAdmissions,
        timelineEditPorts,
        yeastRacks,
        parseYeastArpPattern: parseYeastCommandArpPattern,
        isYeastScalarValue: isYeastCommandScalarValue,
        mintYeastProcessorId: createYeastProcessorApplicationId,
    });
    if (bridged.rejections.length > 0) {
        return { actions: [], rejections: bridged.rejections };
    }
    const postCheckRejection = checkBridgedGraphAndProtections({
        batchInput,
        effectiveCalls,
        bridgedActions: bridged.actions,
        compilerActionCommandGraph,
        batchLocalCreatedIds: Array.from(input.bindingsByName.values(), (binding) => binding.createdId),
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

function readBatchLocalIdentityId(identity: BatchLocalActionIdentity): string {
    if (identity.actionType === 'createBus') {
        return identity.busId;
    }
    if (identity.actionType === 'addDevice') {
        return identity.deviceId;
    }
    if (identity.actionType === 'addTrack') {
        return identity.trackId;
    }
    if (identity.actionType === 'addClip') {
        return identity.clipId;
    }
    return identity.laneId;
}

function toExpandedWorkflowResult(
    workflowResult: Extract<ReturnType<typeof bridgeSpecializedWorkflowPlan>, { status: 'expanded' }>,
    input: BridgeLlmCommandBatchInput
): BridgeLlmCommandBatchResult {
    const withheld = workflowResult.actions.find((action) => isProviderWithheldAppActionType(action.type));
    if (withheld) {
        return { actions: [], rejections: [rejection(0, withheld.type, 'Action is withheld from provider proposals')] };
    }
    const expandedRejection = validateBridgedAuthorityAndProtections({
        actions: workflowResult.actions,
        context: input.context,
        creativeAuthority: input.creativeAuthority,
        protectionFacts: input.protectionFacts,
        batchLocalCreatedIds: workflowResult.batchLocalActionIdentities.map(readBatchLocalIdentityId),
    });
    if (expandedRejection !== null) {
        return { actions: [], rejections: [expandedRejection] };
    }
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
    if (input.creativeAuthority?.mode === 'read-only' && input.effectiveCalls.length > 0) {
        return {
            status: 'rejected',
            rejections: input.effectiveCalls.map((call, index) =>
                rejection(index, call.name, 'Creative authority is read-only and admits no writing command')
            ),
        };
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

function bridgeOversizedBatch(input: BridgeLlmCommandBatchInput): LlmActionBridgeResult {
    return bridgeLlmToolCalls({
        acceptsSidechainInput,
        calls: input.calls,
        context: input.context,
        markerSignatures: input.markerSignatures ?? [],
        projectPunchRegion: createPunchRegionPatch,
        sectionSignatures: input.sectionSignatures ?? [],
        timelineEditPorts,
    });
}

function readWithheldRejection(calls: readonly ToolCallResult[]): LlmActionRejection | null {
    for (const [index, call] of calls.entries()) {
        if (isProviderWithheldAppActionType(call.name)) {
            return rejection(index, call.name, 'Action is withheld from provider proposals');
        }
    }
    return null;
}

/**
 * Deterministic execution-side command-batch bridge (ADR 0076 Option 1).
 * Validates batch/creation budgets, transform proofs, compiler evidence, `$binding` creation
 * references, target ID existence & capabilities, parameter/automation/clip/MIDI bounds, and
 * structured `protectionFacts` without scraping English prompt text.
 */
export function bridgeLlmCommandBatch(input: BridgeLlmCommandBatchInput): BridgeLlmCommandBatchResult {
    const { calls, context, compilerEvidence, workflowCapabilityId, creativeAuthority, midiNoteEditClipId } = input;

    const withheld = readWithheldRejection(calls);
    if (withheld) {
        return { actions: [], rejections: [withheld] };
    }
    const proofCheck = bridgeLlmCommandBatchValidation.validateBatchProofs(input);
    if (proofCheck.status === 'rejected') {
        return { actions: [], rejections: [proofCheck.rejection] };
    }
    if (calls.length > MAX_LLM_ACTIONS_PER_BATCH) {
        return bridgeOversizedBatch(input);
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
        return toExpandedWorkflowResult(workflowResult, input);
    }

    const effectiveCalls = workflowResult.effectiveCalls;
    const effectiveWithheld = readWithheldRejection(effectiveCalls);
    if (effectiveWithheld) {
        return { actions: [], rejections: [effectiveWithheld] };
    }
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
