import { acceptsSidechainInput } from '#/modules/AudioEngine/useCases';
import { createPunchRegionPatch } from '#/modules/Transport/useCases';
import { canonicalJson } from '#/utils/canonicalDigest';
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
import { materializeTransformToolCalls } from './materializeTransformToolCalls';
import { proposalProtection } from './proposalShape/proposalProtection';
import {
    type CompilerResolvedTargetOverride,
    validateArbitraryCommandListEvidence,
} from './validateArbitraryCommandListEvidence';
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

const EXPANDED_WORKFLOW_IDS: ReadonlySet<WorkflowCapabilityId> = new Set([
    'shared-vocal-fx-buses',
    'drum-render-comparison',
    'backing-vocal-plate',
]);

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

function hasExactCanonicalToolCallOrder(
    expected: readonly ToolCallResult[],
    actual: readonly ToolCallResult[]
): boolean {
    return (
        expected.length === actual.length &&
        expected.every(
            (call, index) =>
                call.name === actual[index]?.name &&
                canonicalJson(call.arguments) === canonicalJson(actual[index]?.arguments)
        )
    );
}

function validateTransformProof(
    input: BridgeLlmCommandBatchInput
): { status: 'rejected'; rejection: LlmActionRejection } | { status: 'ok'; transformCalls: ToolCallResult[] } {
    const transformCompilations = input.transformProof?.compilations ?? [];
    const transformCalls = materializeTransformToolCalls(transformCompilations);
    if (
        (input.transformProof !== undefined &&
            (input.transformProof.revision !== input.projectRevision ||
                input.transformProof.creativeAuthorityId !== (input.creativeAuthority?.authorityId ?? null))) ||
        !hasExactCanonicalToolCallOrder(transformCalls, input.calls.slice(0, transformCalls.length)) ||
        transformCompilations.some((compilation) => compilation.revision !== input.projectRevision)
    ) {
        return {
            status: 'rejected',
            rejection: rejection(0, '<batch>', 'Transform compilation does not match the captured batch and revision'),
        };
    }
    return { status: 'ok', transformCalls };
}

function validateCompilerEvidence(
    input: BridgeLlmCommandBatchInput,
    transformCallCount: number
):
    | { status: 'rejected'; rejection: LlmActionRejection }
    | {
          status: 'ok';
          actionCommandGraph?: ActionCommandGraph;
          targetOverridesByCallIndex?: ReadonlyMap<number, readonly CompilerResolvedTargetOverride[]>;
      } {
    if (input.compilerEvidence === undefined) {
        return { status: 'ok' };
    }
    const validation = validateArbitraryCommandListEvidence({
        evidence: input.compilerEvidence,
        calls: input.calls.slice(transformCallCount),
        context: input.context,
        revision: input.projectRevision,
        creativeAuthority: input.creativeAuthority,
    });
    if (validation.status === 'rejected') {
        return { status: 'rejected', rejection: rejection(0, '<batch>', validation.reason) };
    }
    const targetOverridesByCallIndex = new Map(
        [...validation.targetOverridesByCallIndex.entries()].map(([index, overrides]) => [
            index + transformCallCount,
            overrides,
        ])
    );
    const actionCommandGraph: ActionCommandGraph = {
        dependenciesByActionIndex: [
            ...Array.from({ length: transformCallCount }, () => [] as number[]),
            ...validation.actionCommandGraph.dependenciesByActionIndex.map((dependencies) =>
                dependencies.map((index) => index + transformCallCount)
            ),
        ],
        batchLocalBindings: validation.actionCommandGraph.batchLocalBindings.map((binding) => ({
            ...binding,
            producerActionIndex: binding.producerActionIndex + transformCallCount,
        })),
    };
    return { status: 'ok', actionCommandGraph, targetOverridesByCallIndex };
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
    const allowedTrackIds = new Set(
        creativeAuthority.targets.flatMap((target) => [
            ...target.objectIds,
            ...(target.parentTrackId !== null ? [target.parentTrackId] : []),
        ])
    );
    const rejections: LlmActionRejection[] = [];
    for (const [index, call] of calls.entries()) {
        const trackId = call.arguments.trackId;
        if (
            typeof trackId === 'string' &&
            !trackId.startsWith('$') &&
            !allowedTrackIds.has(trackId) &&
            ![...declaredBindings.values()].some((binding) => binding.createdId === trackId)
        ) {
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
        const mergedDependencies = [
            ...new Set([...(input.transformDependencyMap.get(callIndex) ?? []), ...resolved.dependencies]),
        ].toSorted((left, right) => left - right);
        dependenciesByActionIndex.push(mergedDependencies);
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
    if (
        compilerActionCommandGraph !== undefined &&
        (bridged.actions.length !== compilerActionCommandGraph.dependenciesByActionIndex.length ||
            bridged.actions.some((action, index) => action.type !== effectiveCalls[index]?.name))
    ) {
        return {
            actions: [],
            rejections: [rejection(0, '<batch>', 'Compiler action graph no longer matches the bridged command batch')],
        };
    }
    if (batchInput.protectionFacts !== undefined) {
        const changed = proposalProtection.findChange(bridged.actions, batchInput.protectionFacts, batchInput.context);
        if (changed !== null) {
            return {
                actions: [],
                rejections: [
                    rejection(
                        0,
                        '<batch>',
                        `Proposal changes protected "${changed.name}" (${changed.id}), which must remain unchanged`
                    ),
                ],
            };
        }
    }
    const hasBindings = input.bindingsByName.size > 0;
    const hasTransformGraph =
        input.transformDependencyMap.size > 0 ||
        (batchInput.transformProof !== undefined && batchInput.transformProof.compilations.length > 0);
    const actionCommandGraph =
        compilerActionCommandGraph ??
        (hasBindings || hasTransformGraph
            ? bridgeLlmCommandBatchValidation.buildBindingActionCommandGraph(
                  input.bindingsByCallIndex,
                  input.dependenciesByActionIndex
              )
            : undefined);
    return {
        actions: bridged.actions,
        ...input.workflowScopes,
        ...(hasBindings
            ? { batchLocalActionIdentities: [...input.bindingsByName.values()].map(toBatchLocalActionIdentity) }
            : {}),
        ...(actionCommandGraph !== undefined ? { actionCommandGraph } : {}),
        rejections: [],
    };
}

function toExpandedWorkflowResult(
    workflowResult: Extract<ReturnType<typeof bridgeSpecializedWorkflowPlan>, { status: 'expanded' }>
): BridgeLlmCommandBatchResult {
    return {
        actions: workflowResult.actions,
        batchLocalActionIdentities: workflowResult.batchLocalActionIdentities,
        providerKnownTargetIds: workflowResult.providerKnownTargetIds,
        ...(workflowResult.appOwnedRenderTailSeconds !== undefined
            ? { appOwnedRenderTailSeconds: workflowResult.appOwnedRenderTailSeconds }
            : {}),
        ...(workflowResult.nativeLiteralUses !== undefined
            ? { nativeLiteralUses: workflowResult.nativeLiteralUses }
            : {}),
        rejections: [],
    };
}

function validateBatchProofs(input: BridgeLlmCommandBatchInput):
    | { status: 'rejected'; rejection: LlmActionRejection }
    | {
          status: 'ok';
          actionCommandGraph?: ActionCommandGraph;
          targetOverridesByCallIndex?: ReadonlyMap<number, readonly CompilerResolvedTargetOverride[]>;
      } {
    const transformCheck = validateTransformProof(input);
    if (transformCheck.status === 'rejected') {
        return transformCheck;
    }
    const transformCallCount = transformCheck.transformCalls.length;
    const compilerCheck = validateCompilerEvidence(input, transformCallCount);
    if (compilerCheck.status === 'rejected') {
        return compilerCheck;
    }
    if (
        (compilerCheck.actionCommandGraph !== undefined || transformCallCount > 0) &&
        input.workflowCapabilityId !== undefined &&
        EXPANDED_WORKFLOW_IDS.has(input.workflowCapabilityId)
    ) {
        return {
            status: 'rejected',
            rejection: rejection(
                0,
                '<batch>',
                'Compiler command graphs cannot enter application-expanded specialized workflows'
            ),
        };
    }
    return compilerCheck;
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

    const proofCheck = validateBatchProofs(input);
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
    const collectedBindings = collectBatchLocalCreationBindings(effectiveCalls, context);
    if (collectedBindings.status === 'rejected') {
        return { actions: [], rejections: [collectedBindings.rejection] };
    }
    const authorityRejections = validateCreativeAuthorityScope(
        effectiveCalls,
        creativeAuthority,
        collectedBindings.bindingsByName
    );
    if (authorityRejections.length > 0) {
        return { actions: [], rejections: authorityRejections };
    }
    const budgetRejection = validateCreationBudgets(effectiveCalls, creativeAuthority);
    if (budgetRejection !== null) {
        return { actions: [], rejections: [budgetRejection] };
    }

    const transformDependencyMap = bridgeLlmCommandBatchValidation.buildTransformDependencyMap(
        input.transformProof?.compilations ?? []
    );
    const validated = groundAndValidateCalls({
        effectiveCalls,
        context,
        bindingsByName: collectedBindings.bindingsByName,
        bindingsByCallIndex: collectedBindings.bindingsByCallIndex,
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
        bindingsByName: collectedBindings.bindingsByName,
        bindingsByCallIndex: collectedBindings.bindingsByCallIndex,
        compilerActionCommandGraph: proofCheck.actionCommandGraph,
        compilerTargetOverridesByCallIndex: proofCheck.targetOverridesByCallIndex,
        transformDependencyMap,
        workflowScopes: workflowResult.scopes,
        workflowSidechainAdmissions: workflowResult.sidechainRouteDeviceAdmissions,
    });
}
