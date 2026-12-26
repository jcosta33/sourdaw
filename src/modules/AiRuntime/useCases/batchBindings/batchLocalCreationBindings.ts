import { type ProjectContext } from '../../models/ProjectContext';
import { type LlmActionRejection } from '../../transformers/llmActionBridge';
import { type ToolCallResult } from '../../transformers/toolCallParser';
import { normalizeSafeProjectName } from '../../validators/normalizeSafeProjectName';
import { normalizePromptText } from '../agentReference/groundingStrategies/normalizePromptText';

import { type BatchLocalActionIdentity } from './BatchLocalActionIdentity';
import {
    BATCH_LOCAL_BINDING_PATTERN,
    BATCH_LOCAL_BINDING_PRODUCER_NAMES,
    GENERATED_BATCH_LOCAL_ID_PREFIXES,
    type BatchLocalBindingProducer,
    type BatchLocalBindingProducerName,
    resolveBatchLocalBindingProducer,
} from './batchLocalBindingProducers';

export type BatchLocalCreationBinding = BatchLocalBindingProducer & {
    actionOrdinal: number;
    actionType: BatchLocalBindingProducerName;
    binding: string;
    callIndex: number;
    createdId: string;
    initialDeviceId?: string;
    name: string;
};

type PlannedTrackName = {
    callIndex: number;
    isBoundBus: boolean;
    name: string;
};

export type CollectBatchLocalCreationBindingsResult =
    | {
          status: 'accepted';
          bindingsByCallIndex: ReadonlyMap<number, BatchLocalCreationBinding>;
          bindingsByName: ReadonlyMap<string, BatchLocalCreationBinding>;
      }
    | { status: 'rejected'; rejection: LlmActionRejection };

export type ResolveBatchLocalCreationReferenceResult =
    | { status: 'none' }
    | { status: 'resolved'; binding: BatchLocalCreationBinding }
    | { status: 'rejected'; reason: string };

function rejection(index: number, name: string, reason: string): LlmActionRejection {
    return { index, name, reason };
}

function isBatchLocalCreationActionType(name: string): name is BatchLocalBindingProducerName {
    return BATCH_LOCAL_BINDING_PRODUCER_NAMES.has(name);
}

function namesOverlap(left: string, right: string): boolean {
    const normalizedLeft = normalizePromptText(left);
    const normalizedRight = normalizePromptText(right);
    return (
        ` ${normalizedLeft} `.includes(` ${normalizedRight} `) || ` ${normalizedRight} `.includes(` ${normalizedLeft} `)
    );
}

function collectPlannedTrackNames(calls: readonly ToolCallResult[]): PlannedTrackName[] {
    const plannedTrackNames: PlannedTrackName[] = [];
    for (const [callIndex, call] of calls.entries()) {
        if (call.name !== 'createBus' && call.name !== 'addTrack') {
            continue;
        }
        const name = normalizeSafeProjectName(call.arguments.name);
        if (!name) {
            continue;
        }
        plannedTrackNames.push({
            callIndex,
            isBoundBus: call.name === 'createBus' && call.arguments.binding !== undefined,
            name,
        });
    }
    return plannedTrackNames;
}

/**
 * A bound bus takes a name from the plan, so it may not shadow a track the plan or the project
 * already names — an anaphoric reference to either would otherwise resolve to two candidates.
 */
function findBoundBusNameCollision(input: {
    callIndex: number;
    name: string;
    plannedTrackNames: readonly PlannedTrackName[];
    reservedNames: ReadonlySet<string>;
}): string | null {
    const collidingUnboundTrack = input.plannedTrackNames.find(
        (plannedTrack) =>
            plannedTrack.callIndex !== input.callIndex &&
            !plannedTrack.isBoundBus &&
            namesOverlap(input.name, plannedTrack.name)
    );
    if (collidingUnboundTrack) {
        return `Bound bus name collides with an unbound planned track: ${collidingUnboundTrack.name}`;
    }
    if (input.reservedNames.has(normalizePromptText(input.name))) {
        return `Bound bus name collides with an existing or earlier planned track: ${input.name}`;
    }
    return null;
}

function validateBoundBindingName(
    bindingName: unknown,
    callIndex: number,
    callName: string,
    bindingsByName: ReadonlyMap<string, BatchLocalCreationBinding>
): { status: 'accepted'; bindingName: string } | { status: 'rejected'; rejection: LlmActionRejection } {
    if (typeof bindingName !== 'string' || !BATCH_LOCAL_BINDING_PATTERN.test(bindingName)) {
        return {
            status: 'rejected',
            rejection: rejection(
                callIndex,
                callName,
                'Batch-local binding must start with a lowercase letter and contain at most 64 lowercase letters, digits, or hyphens'
            ),
        };
    }
    if (bindingsByName.has(bindingName)) {
        return {
            status: 'rejected',
            rejection: rejection(callIndex, callName, `Duplicate batch-local binding: ${bindingName}`),
        };
    }
    return { status: 'accepted', bindingName };
}

function createBoundCreationBinding(input: {
    actionOrdinal: number;
    bindingsByName: ReadonlyMap<string, BatchLocalCreationBinding>;
    call: ToolCallResult;
    callIndex: number;
    context: ProjectContext;
    plannedTrackNames: readonly PlannedTrackName[];
    reservedBusNames: Set<string>;
}): { status: 'accepted'; binding: BatchLocalCreationBinding } | { status: 'rejected'; rejection: LlmActionRejection } {
    const { actionOrdinal, bindingsByName, call, callIndex, context, plannedTrackNames, reservedBusNames } = input;
    const validName = validateBoundBindingName(call.arguments.binding, callIndex, call.name, bindingsByName);
    if (validName.status === 'rejected') {
        return validName;
    }
    const producer = resolveBatchLocalBindingProducer({
        arguments: call.arguments,
        context,
        name: call.name,
        producersByBinding: bindingsByName,
    });
    if (producer === null) {
        return {
            status: 'rejected',
            rejection: rejection(callIndex, call.name, 'A bound creation must declare one typed created object'),
        };
    }
    const name = normalizeSafeProjectName(
        producer.createdDeviceName ?? producer.createdAutomationLane?.parameterName ?? call.arguments.name
    );
    if (!name) {
        return {
            status: 'rejected',
            rejection: rejection(callIndex, call.name, 'A bound creation requires one safe name'),
        };
    }
    if (call.name === 'createBus') {
        const collision = findBoundBusNameCollision({
            callIndex,
            name,
            plannedTrackNames,
            reservedNames: reservedBusNames,
        });
        if (collision !== null) {
            return { status: 'rejected', rejection: rejection(callIndex, call.name, collision) };
        }
        reservedBusNames.add(normalizePromptText(name));
    }
    const actionType = call.name;
    if (!isBatchLocalCreationActionType(actionType)) {
        return {
            status: 'rejected',
            rejection: rejection(callIndex, call.name, 'A bound creation must declare one typed created object'),
        };
    }
    const binding: BatchLocalCreationBinding = {
        ...producer,
        actionOrdinal,
        actionType,
        binding: validName.bindingName,
        callIndex,
        createdId: `${GENERATED_BATCH_LOCAL_ID_PREFIXES[actionType]}${crypto.randomUUID()}`,
        name,
    };
    if (actionType === 'addTrack' && producer.trackKind === 'midi') {
        binding.initialDeviceId = `device-command-${crypto.randomUUID()}`;
    }
    return { status: 'accepted', binding };
}

function collectBatchLocalCreationBindings(
    calls: readonly ToolCallResult[],
    context: ProjectContext
): CollectBatchLocalCreationBindingsResult {
    const bindingsByCallIndex = new Map<number, BatchLocalCreationBinding>();
    const bindingsByName = new Map<string, BatchLocalCreationBinding>();
    const plannedTrackNames = collectPlannedTrackNames(calls);
    const reservedBusNames = new Set(context.tracks.map((track) => normalizePromptText(track.name)));
    const ordinalsByActionType = new Map<string, number>();

    for (const [callIndex, call] of calls.entries()) {
        if (!isBatchLocalCreationActionType(call.name)) {
            continue;
        }
        const actionOrdinal = ordinalsByActionType.get(call.name) ?? 0;
        ordinalsByActionType.set(call.name, actionOrdinal + 1);
        if (call.arguments.binding === undefined) {
            continue;
        }
        const created = createBoundCreationBinding({
            actionOrdinal,
            bindingsByName,
            call,
            callIndex,
            context,
            plannedTrackNames,
            reservedBusNames,
        });
        if (created.status === 'rejected') {
            return created;
        }
        bindingsByCallIndex.set(callIndex, created.binding);
        bindingsByName.set(created.binding.binding, created.binding);
    }

    return { status: 'accepted', bindingsByCallIndex, bindingsByName };
}

function resolveBatchLocalCreationReference(
    assertedValue: unknown,
    callIndex: number,
    visibleBindings: ReadonlyMap<string, BatchLocalCreationBinding>,
    declaredBindings: ReadonlyMap<string, BatchLocalCreationBinding>
): ResolveBatchLocalCreationReferenceResult {
    if (typeof assertedValue !== 'string' || !assertedValue.startsWith('$')) {
        return { status: 'none' };
    }
    const bindingName = assertedValue.slice(1);
    if (!BATCH_LOCAL_BINDING_PATTERN.test(bindingName)) {
        return { status: 'rejected', reason: `Malformed batch-local reference: ${assertedValue}` };
    }
    const visible = visibleBindings.get(bindingName);
    if (visible) {
        return { status: 'resolved', binding: visible };
    }
    const declared = declaredBindings.get(bindingName);
    if (declared && declared.callIndex > callIndex) {
        return { status: 'rejected', reason: `Forward batch-local reference is not allowed: ${assertedValue}` };
    }
    return { status: 'rejected', reason: `Unknown batch-local reference: ${assertedValue}` };
}

function toBatchLocalActionIdentity(binding: BatchLocalCreationBinding): BatchLocalActionIdentity {
    const { actionOrdinal, createdId } = binding;
    if (binding.actionType === 'addTrack') {
        const identity: Extract<BatchLocalActionIdentity, { actionType: 'addTrack' }> = {
            actionOrdinal,
            actionType: 'addTrack',
            trackId: createdId,
        };
        if (binding.initialDeviceId !== undefined) {
            identity.initialDeviceId = binding.initialDeviceId;
        }
        return identity;
    }
    if (binding.actionType === 'addClip') {
        return { actionOrdinal, actionType: 'addClip', clipId: createdId };
    }
    if (binding.actionType === 'addDevice') {
        return { actionOrdinal, actionType: 'addDevice', deviceId: createdId };
    }
    if (binding.actionType === 'addAutomationLane') {
        return { actionOrdinal, actionType: 'addAutomationLane', laneId: createdId };
    }
    return { actionOrdinal, actionType: 'createBus', busId: createdId };
}

function stripBatchLocalBinding(call: ToolCallResult): ToolCallResult {
    if (!isBatchLocalCreationActionType(call.name) || call.arguments.binding === undefined) {
        return call;
    }
    const { binding: _removed, ...rest } = call.arguments;
    return { ...call, arguments: rest };
}

export const batchLocalCreationBindings = {
    collect: collectBatchLocalCreationBindings,
    isActionType: isBatchLocalCreationActionType,
    resolveReference: resolveBatchLocalCreationReference,
    strip: stripBatchLocalBinding,
    toActionIdentity: toBatchLocalActionIdentity,
} as const;
