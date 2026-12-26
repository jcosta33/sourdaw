import { getPluginById } from '#/modules/Arrangement/useCases';
import { getExecutableAppActionGroundingRules, isExecutableAppActionType } from '#/modules/Command/useCases';
import { canonicalJson } from '#/utils/canonicalDigest';

import { type ActionCommandGraph } from '../models/ActionCommandGraph';
import { type CreativeRequestAuthority } from '../models/CreativeInterpretation';
import { type ProjectContext } from '../models/ProjectContext';
import { type RetainedCommandSet } from '../models/RetainedCompilation';
import { type WorkflowCapabilityId } from '../models/WorkflowCapability';
import { type LlmActionRejection } from '../transformers/llmActionBridge';
import { isValidParameterValue } from '../transformers/llmActionStrategies/bridgeArgumentGuards';
import { type ToolCallResult } from '../transformers/toolCallParser';

import { type BatchLocalCreationBinding } from './batchBindings/batchLocalCreationBindings';
import { batchValidationHelpers } from './batchBindings/batchValidationHelpers';
import { isAgentReferenceCapabilityCandidate } from './batchBindings/isAgentReferenceCapabilityCandidate';
import { projectBatchLocalCreation } from './batchBindings/projectBatchLocalCreation';
import { type ArbitraryCommandListEvidence } from './compileArbitraryCommandList';
import { materializeTransformToolCalls } from './materializeTransformToolCalls';
import {
    type CompilerResolvedTargetOverride,
    validateArbitraryCommandListEvidence,
} from './validateArbitraryCommandListEvidence';

const { getAutomationLaneValueRange, validatePlanCreatedClipSpan, validatePlanCreatedNotes } = batchValidationHelpers;

const EXPANDED_WORKFLOW_IDS: ReadonlySet<WorkflowCapabilityId> = new Set([
    'shared-vocal-fx-buses',
    'drum-render-comparison',
    'backing-vocal-plate',
]);

function rejection(index: number, name: string, reason: string): LlmActionRejection {
    return { index, name, reason };
}

function isValidTargetId(input: {
    capability: string;
    context: ProjectContext;
    dependencyId?: string;
    id: string;
}): boolean {
    if (input.capability === 'output' && input.id === 'master') {
        return true;
    }
    return isAgentReferenceCapabilityCandidate(input);
}

function formatInvalidTargetValue(value: unknown): string {
    return typeof value === 'string' ? value : JSON.stringify(value);
}

function validateTargetRules(
    call: ToolCallResult,
    callIndex: number,
    context: ProjectContext,
    targetRules: NonNullable<ReturnType<typeof getExecutableAppActionGroundingRules>>['targetRules']
): LlmActionRejection | null {
    for (const targetRule of targetRules) {
        const asserted = call.arguments[targetRule.argument];
        if (asserted === undefined || (asserted === null && targetRule.argument === 'vcaGroupId')) {
            continue;
        }
        const dependencyValue = targetRule.dependsOn !== undefined ? call.arguments[targetRule.dependsOn] : undefined;
        const dependencyId = typeof dependencyValue === 'string' ? dependencyValue : undefined;
        if (targetRule.cardinality === 'many') {
            const invalid =
                !Array.isArray(asserted) ||
                asserted.some(
                    (item) =>
                        typeof item !== 'string' ||
                        !isValidTargetId({ capability: targetRule.capability, context, dependencyId, id: item })
                );
            if (invalid) {
                return rejection(
                    callIndex,
                    call.name,
                    `Target list ${targetRule.argument} contains an invalid ${targetRule.capability}`
                );
            }
            continue;
        }
        if (
            typeof asserted !== 'string' ||
            !isValidTargetId({ capability: targetRule.capability, context, dependencyId, id: asserted })
        ) {
            return rejection(
                callIndex,
                call.name,
                `Target ${targetRule.argument} (${formatInvalidTargetValue(asserted)}) is not a valid ${targetRule.capability}`
            );
        }
    }
    return null;
}

function isDeviceParameterInBounds(
    deviceId: unknown,
    paramId: unknown,
    asserted: number,
    context: ProjectContext
): boolean {
    const device = context.tracks.flatMap((track) => track.devices).find((candidate) => candidate.id === deviceId);
    if (device === undefined) {
        return false;
    }
    const parameter = device.parameters?.find((candidate) => candidate.id === paramId);
    if (parameter !== undefined) {
        return isValidParameterValue(parameter, asserted);
    }
    const descriptorParam = getPluginById(device.type)?.parameters.find((candidate) => candidate.id === paramId);
    return (
        descriptorParam !== undefined &&
        Number.isFinite(asserted) &&
        asserted >= descriptorParam.minValue &&
        asserted <= descriptorParam.maxValue
    );
}

function validateValueRules(
    call: ToolCallResult,
    callIndex: number,
    context: ProjectContext,
    valueRules: NonNullable<ReturnType<typeof getExecutableAppActionGroundingRules>>['valueRules']
): LlmActionRejection | null {
    for (const valueRule of valueRules) {
        if (valueRule.kind !== 'number-if-present') {
            continue;
        }
        const asserted = call.arguments[valueRule.argument];
        if (typeof asserted !== 'number') {
            continue;
        }
        if (valueRule.descriptorUnitSource !== undefined) {
            const deviceId = call.arguments[valueRule.descriptorUnitSource.deviceIdArgument];
            const paramId = call.arguments[valueRule.descriptorUnitSource.paramIdArgument];
            if (!isDeviceParameterInBounds(deviceId, paramId, asserted, context)) {
                return rejection(
                    callIndex,
                    call.name,
                    `Parameter value ${String(asserted)} is out of bounds for ${String(paramId)}`
                );
            }
        }
        const lane = getAutomationLaneValueRange(valueRule, call.arguments, context);
        if (
            lane === null ||
            (lane !== undefined && (!Number.isFinite(asserted) || asserted < lane.minValue || asserted > lane.maxValue))
        ) {
            return rejection(
                callIndex,
                call.name,
                `Automation value ${String(asserted)} is out of range for lane ${String(call.arguments.laneId)}`
            );
        }
    }
    return null;
}

function validateClipAndNotesBounds(
    call: ToolCallResult,
    callIndex: number,
    visibleBindings: ReadonlyMap<string, BatchLocalCreationBinding>
): LlmActionRejection | null {
    if (call.name === 'addClip') {
        const spanReason = validatePlanCreatedClipSpan(call.arguments);
        return spanReason === null ? null : rejection(callIndex, call.name, spanReason);
    }
    if (call.name === 'addNotes' && typeof call.arguments.clipId === 'string') {
        const boundClip = [...visibleBindings.values()].find(
            (binding) => binding.actionType === 'addClip' && binding.createdId === call.arguments.clipId
        );
        if (boundClip !== undefined) {
            const notesReason = validatePlanCreatedNotes(call.arguments, boundClip.createdClipSpanBeats);
            return notesReason === null ? null : rejection(callIndex, call.name, notesReason);
        }
    }
    return null;
}

function validateCallTargetsAndBounds(input: {
    call: ToolCallResult;
    callIndex: number;
    context: ProjectContext;
    midiNoteEditClipId: string | undefined;
    visibleBindings: ReadonlyMap<string, BatchLocalCreationBinding>;
}): LlmActionRejection | null {
    const { call, callIndex, context, midiNoteEditClipId, visibleBindings } = input;
    if (!isExecutableAppActionType(call.name)) {
        return rejection(callIndex, call.name, `Unsupported action type: ${call.name}`);
    }
    if (
        call.name === 'editMidiNotes' &&
        midiNoteEditClipId !== undefined &&
        call.arguments.clipId !== midiNoteEditClipId
    ) {
        return rejection(callIndex, call.name, 'editMidiNotes clipId does not match the admitted clip guard');
    }

    const groundingRules = getExecutableAppActionGroundingRules(call.name);
    if (groundingRules !== null) {
        const targetRejection = validateTargetRules(call, callIndex, context, groundingRules.targetRules);
        if (targetRejection !== null) {
            return targetRejection;
        }
        const valueRejection = validateValueRules(call, callIndex, context, groundingRules.valueRules);
        if (valueRejection !== null) {
            return valueRejection;
        }
    }
    return validateClipAndNotesBounds(call, callIndex, visibleBindings);
}

function projectTrackOrClipBinding(
    context: ProjectContext,
    binding: BatchLocalCreationBinding,
    grounded: ToolCallResult
): ProjectContext | null {
    if ((binding.actionType === 'addTrack' || binding.actionType === 'createBus') && binding.trackKind !== undefined) {
        const spec: Parameters<typeof projectBatchLocalCreation>[1] = {
            createdId: binding.createdId,
            kind: 'track',
            name: binding.name,
            trackKind: binding.trackKind,
        };
        if (binding.initialDeviceId !== undefined) {
            spec.initialDeviceId = binding.initialDeviceId;
        }
        return projectBatchLocalCreation(context, spec);
    }
    if (
        binding.actionType === 'addClip' &&
        typeof grounded.arguments.trackId === 'string' &&
        typeof grounded.arguments.startBeat === 'number' &&
        typeof grounded.arguments.endBeat === 'number'
    ) {
        return projectBatchLocalCreation(context, {
            createdId: binding.createdId,
            endBeat: grounded.arguments.endBeat,
            kind: 'clip',
            name: binding.name,
            parentTrackId: grounded.arguments.trackId,
            startBeat: grounded.arguments.startBeat,
        });
    }
    return null;
}

function projectBindingIntoContext(
    context: ProjectContext,
    binding: BatchLocalCreationBinding,
    grounded: ToolCallResult
): ProjectContext {
    const trackOrClip = projectTrackOrClipBinding(context, binding, grounded);
    if (trackOrClip !== null) {
        return trackOrClip;
    }
    if (
        binding.actionType === 'addDevice' &&
        typeof grounded.arguments.trackId === 'string' &&
        binding.createdDeviceType !== undefined &&
        binding.createdDeviceParameters !== undefined
    ) {
        const spec: Parameters<typeof projectBatchLocalCreation>[1] = {
            createdId: binding.createdId,
            deviceType: binding.createdDeviceType,
            kind: 'device',
            name: binding.name,
            parameters: binding.createdDeviceParameters,
            parentTrackId: grounded.arguments.trackId,
        };
        if (typeof grounded.arguments.afterDeviceId === 'string') {
            spec.afterDeviceId = grounded.arguments.afterDeviceId;
        }
        return projectBatchLocalCreation(context, spec);
    }
    if (
        binding.actionType === 'addAutomationLane' &&
        typeof grounded.arguments.trackId === 'string' &&
        binding.createdAutomationLane !== undefined
    ) {
        return projectBatchLocalCreation(context, {
            ...binding.createdAutomationLane,
            createdId: binding.createdId,
            kind: 'automation-lane',
            parentTrackId: grounded.arguments.trackId,
        });
    }
    return context;
}

function buildTransformDependencyMap(compilations: readonly RetainedCommandSet[]): Map<number, number[]> {
    const result = new Map<number, number[]>();
    let offset = 0;
    for (const compilation of compilations) {
        const keyToIndex = new Map<string, number>();
        for (const [localIndex, command] of compilation.commands.entries()) {
            keyToIndex.set(command.key, offset + localIndex);
        }
        for (const [localIndex, command] of compilation.commands.entries()) {
            if (command.dependencyKeys.length === 0) {
                continue;
            }
            const deps = command.dependencyKeys
                .map((key) => keyToIndex.get(key))
                .filter((index): index is number => index !== undefined)
                .toSorted((left, right) => left - right);
            if (deps.length > 0) {
                result.set(offset + localIndex, deps);
            }
        }
        offset += compilation.commands.length;
    }
    return result;
}

function buildBindingActionCommandGraph(
    bindingsByCallIndex: ReadonlyMap<number, BatchLocalCreationBinding>,
    dependenciesByActionIndex: number[][]
): ActionCommandGraph {
    return {
        dependenciesByActionIndex,
        batchLocalBindings: [...bindingsByCallIndex.entries()]
            .toSorted(([left], [right]) => left - right)
            .map(([producerActionIndex, binding]) => ({
                bindingId: `$${binding.binding}`,
                producerActionIndex,
                producerArgument: binding.producerArgument,
            })),
    };
}

type BatchProofInput = {
    calls: readonly ToolCallResult[];
    context: ProjectContext;
    compilerEvidence?: ArbitraryCommandListEvidence;
    transformProof?: {
        revision: string;
        creativeAuthorityId: string | null;
        compilations: readonly RetainedCommandSet[];
    };
    projectRevision?: string;
    workflowCapabilityId?: WorkflowCapabilityId;
    creativeAuthority?: CreativeRequestAuthority;
};

function normalizeCallSequence(calls: readonly ToolCallResult[]): Array<{ name: string; arguments: unknown }> {
    return calls.map(({ name, arguments: args }) => ({ name, arguments: args }));
}

function hasExactCanonicalToolCallOrder(
    expected: readonly ToolCallResult[],
    actual: readonly ToolCallResult[]
): boolean {
    return canonicalJson(normalizeCallSequence(expected)) === canonicalJson(normalizeCallSequence(actual));
}

function validateTransformProof(
    input: BatchProofInput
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
    input: BatchProofInput,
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
    const targetOverridesByCallIndex = new Map<number, readonly CompilerResolvedTargetOverride[]>();
    for (const [index, overrides] of validation.targetOverridesByCallIndex.entries()) {
        targetOverridesByCallIndex.set(index + transformCallCount, overrides);
    }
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

function validateBatchProofs(input: BatchProofInput):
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

/** Validation and prospective-context projection helpers for `bridgeLlmCommandBatch`. */
export const bridgeLlmCommandBatchValidation = {
    validateBatchProofs,
    validateCallTargetsAndBounds,
    projectBindingIntoContext,
    buildTransformDependencyMap,
    buildBindingActionCommandGraph,
};
