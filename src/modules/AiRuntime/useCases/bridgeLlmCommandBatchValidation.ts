import { getPluginById } from '#/modules/Arrangement/useCases';
import { getExecutableAppActionGroundingRules, isExecutableAppActionType } from '#/modules/Command/useCases';

import { type ProjectContext } from '../models/ProjectContext';
import { type LlmActionRejection } from '../transformers/llmActionBridge';
import { isValidParameterValue } from '../transformers/llmActionStrategies/bridgeArgumentGuards';
import { type ToolCallResult } from '../transformers/toolCallParser';

import { type BatchLocalCreationBinding } from './batchBindings/batchLocalCreationBindings';
import { batchValidationHelpers } from './batchBindings/batchValidationHelpers';
import { isAgentReferenceCapabilityCandidate } from './batchBindings/isAgentReferenceCapabilityCandidate';
import { projectBatchLocalCreation } from './batchBindings/projectBatchLocalCreation';

const { getAutomationLaneValueRange, validatePlanCreatedClipSpan, validatePlanCreatedNotes } = batchValidationHelpers;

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

/** Validates target IDs, capabilities, parameter/automation bounds, clip spans, and MIDI note windows. */
export function validateCallTargetsAndBounds(input: {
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
        for (const targetRule of groundingRules.targetRules) {
            const asserted = call.arguments[targetRule.argument];
            if (asserted === undefined || (asserted === null && targetRule.argument === 'vcaGroupId')) {
                continue;
            }
            const dependencyValue =
                targetRule.dependsOn !== undefined ? call.arguments[targetRule.dependsOn] : undefined;
            const dependencyId = typeof dependencyValue === 'string' ? dependencyValue : undefined;

            if (targetRule.cardinality === 'many') {
                if (
                    !Array.isArray(asserted) ||
                    asserted.some(
                        (item) =>
                            typeof item !== 'string' ||
                            !isValidTargetId({ capability: targetRule.capability, context, dependencyId, id: item })
                    )
                ) {
                    return rejection(
                        callIndex,
                        call.name,
                        `Target list ${targetRule.argument} contains an invalid ${targetRule.capability}`
                    );
                }
            } else if (
                typeof asserted !== 'string' ||
                !isValidTargetId({ capability: targetRule.capability, context, dependencyId, id: asserted })
            ) {
                return rejection(
                    callIndex,
                    call.name,
                    `Target ${targetRule.argument} (${String(asserted)}) is not a valid ${targetRule.capability}`
                );
            }
        }

        for (const valueRule of groundingRules.valueRules) {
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
                const device = context.tracks
                    .flatMap((track) => track.devices)
                    .find((candidate) => candidate.id === deviceId);
                const parameter = device?.parameters?.find((candidate) => candidate.id === paramId);
                if (parameter !== undefined) {
                    if (!isValidParameterValue(parameter, asserted)) {
                        return rejection(
                            callIndex,
                            call.name,
                            `Parameter value ${String(asserted)} is out of bounds for ${String(paramId)}`
                        );
                    }
                } else if (device !== undefined) {
                    const descriptorParam = getPluginById(device.type)?.parameters.find(
                        (candidate) => candidate.id === paramId
                    );
                    if (
                        descriptorParam === undefined ||
                        !Number.isFinite(asserted) ||
                        asserted < descriptorParam.minValue ||
                        asserted > descriptorParam.maxValue
                    ) {
                        return rejection(
                            callIndex,
                            call.name,
                            `Parameter value ${String(asserted)} is out of bounds for ${String(paramId)}`
                        );
                    }
                } else {
                    return rejection(
                        callIndex,
                        call.name,
                        `Parameter value ${String(asserted)} is out of bounds for ${String(paramId)}`
                    );
                }
            }
            const lane = getAutomationLaneValueRange(valueRule, call.arguments, context);
            if (lane === null || (lane !== undefined && (asserted < lane.minValue || asserted > lane.maxValue))) {
                return rejection(
                    callIndex,
                    call.name,
                    `Automation value ${String(asserted)} is out of range for lane ${String(call.arguments.laneId)}`
                );
            }
        }
    }

    if (call.name === 'addClip') {
        const spanReason = validatePlanCreatedClipSpan(call.arguments);
        if (spanReason !== null) {
            return rejection(callIndex, call.name, spanReason);
        }
    }
    if (call.name === 'addNotes' && typeof call.arguments.clipId === 'string') {
        const boundClip = [...visibleBindings.values()].find(
            (binding) => binding.actionType === 'addClip' && binding.createdId === call.arguments.clipId
        );
        if (boundClip !== undefined) {
            const notesReason = validatePlanCreatedNotes(call.arguments, boundClip.createdClipSpanBeats);
            if (notesReason !== null) {
                return rejection(callIndex, call.name, notesReason);
            }
        }
    }
    return null;
}

/** Projects a batch-local creation binding into the prospective planning context for subsequent calls. */
export function projectBindingIntoContext(
    context: ProjectContext,
    binding: BatchLocalCreationBinding,
    grounded: ToolCallResult
): ProjectContext {
    if ((binding.actionType === 'addTrack' || binding.actionType === 'createBus') && binding.trackKind !== undefined) {
        return projectBatchLocalCreation(context, {
            createdId: binding.createdId,
            kind: 'track',
            name: binding.name,
            trackKind: binding.trackKind,
            ...(binding.initialDeviceId !== undefined ? { initialDeviceId: binding.initialDeviceId } : {}),
        });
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
    if (
        binding.actionType === 'addDevice' &&
        typeof grounded.arguments.trackId === 'string' &&
        binding.createdDeviceType !== undefined &&
        binding.createdDeviceParameters !== undefined
    ) {
        return projectBatchLocalCreation(context, {
            ...(typeof grounded.arguments.afterDeviceId === 'string'
                ? { afterDeviceId: grounded.arguments.afterDeviceId }
                : {}),
            createdId: binding.createdId,
            deviceType: binding.createdDeviceType,
            kind: 'device',
            name: binding.name,
            parameters: binding.createdDeviceParameters,
            parentTrackId: grounded.arguments.trackId,
        });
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
