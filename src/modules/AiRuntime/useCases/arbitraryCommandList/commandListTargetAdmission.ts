import { type ProjectContext } from '../../models/ProjectContext';
import { type SemanticCommandListItem, SEMANTIC_COMMAND_LIST_MAX_COMMANDS } from '../../models/SemanticCommandList';

import {
    BATCH_LOCAL_BINDING_PATTERN,
    CAPABILITIES_REQUIRING_CONCRETE_DEPENDENCY,
} from '../agentReference/batchLocalBindingProducers';
import { isAgentReferenceCapabilityCandidate } from '../agentReference/isAgentReferenceCapabilityCandidate';
import { isBatchLocalDeviceParameterTarget } from '../agentReference/isBatchLocalDeviceParameterTarget';

import {
    type ArbitraryCommandListDirectTargetEvidence,
    type DeclaredBatchLocalProducer,
    type ExecutableAppActionTargetRule,
    type RejectedCompilation,
} from './arbitraryCommandListTypes';

const MAX_QUOTED_REFERENCE_LENGTH = 64;

type AdmitCommandListTargetsInput = {
    context: ProjectContext;
    item: SemanticCommandListItem;
    itemsById: ReadonlyMap<string, SemanticCommandListItem>;
    producersByBinding: ReadonlyMap<string, DeclaredBatchLocalProducer>;
    selectorArgument?: string;
    admittedMidiEditClipId?: string;
    selectorStableIds?: readonly string[];
    targetRules: readonly ExecutableAppActionTargetRule[];
};

function isSafeId(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

function parseIdList(value: unknown, label: string): string[] | RejectedCompilation {
    if (!Array.isArray(value) || value.length > SEMANTIC_COMMAND_LIST_MAX_COMMANDS) {
        return { status: 'rejected', reason: `${label} must contain bounded stable IDs.` };
    }
    const ids: string[] = [];
    for (const entry of value) {
        if (!isSafeId(entry)) {
            return { status: 'rejected', reason: `${label} must contain bounded stable IDs.` };
        }
        if (ids.includes(entry)) {
            return { status: 'rejected', reason: `${label} contains duplicate stable IDs.` };
        }
        ids.push(entry);
    }
    return ids;
}

function dependsTransitivelyOn(
    item: SemanticCommandListItem,
    dependencyId: string,
    itemsById: ReadonlyMap<string, SemanticCommandListItem>
): boolean {
    const visited = new Set<string>();
    const pending: string[] = [];
    if (item.dependsOn !== undefined) {
        pending.push(...item.dependsOn);
    }
    while (pending.length > 0) {
        const candidateId = pending.pop();
        if (candidateId === undefined || visited.has(candidateId)) {
            continue;
        }
        if (candidateId === dependencyId) {
            return true;
        }
        visited.add(candidateId);
        const dependencyIds = itemsById.get(candidateId)?.dependsOn;
        if (dependencyIds !== undefined) {
            pending.push(...dependencyIds);
        }
    }
    return false;
}

function resolvesBatchLocalDeviceParameterTarget(input: {
    dependencyArgument: string | undefined;
    item: SemanticCommandListItem;
    itemsById: ReadonlyMap<string, SemanticCommandListItem>;
    parameterId: unknown;
    producersByBinding: ReadonlyMap<string, DeclaredBatchLocalProducer>;
}): boolean {
    if (input.dependencyArgument === undefined) {
        return false;
    }
    const dependencyReference = input.item.arguments[input.dependencyArgument];
    if (typeof dependencyReference !== 'string' || !dependencyReference.startsWith('$')) {
        return false;
    }
    const producer = input.producersByBinding.get(dependencyReference.slice(1));
    return (
        producer !== undefined &&
        producer.createdDeviceType !== undefined &&
        dependsTransitivelyOn(input.item, producer.itemId, input.itemsById) &&
        isBatchLocalDeviceParameterTarget(producer, input.parameterId)
    );
}

function hasBoundedDirectTarget(
    input: { selectorArgument?: string; admittedMidiEditClipId?: string },
    targetArgument: string,
    value: unknown
): boolean {
    return (
        input.selectorArgument !== undefined ||
        (input.admittedMidiEditClipId !== undefined &&
            targetArgument === 'clipId' &&
            value === input.admittedMidiEditClipId)
    );
}

function readBatchLocalTargetStableIds(input: {
    item: SemanticCommandListItem;
    itemsById: ReadonlyMap<string, SemanticCommandListItem>;
    producersByBinding: ReadonlyMap<string, DeclaredBatchLocalProducer>;
    targetRule: ExecutableAppActionTargetRule;
    value: string;
}): string[] | RejectedCompilation {
    if (input.targetRule.cardinality === 'many' || input.targetRule.allowBatchLocal === false) {
        return { status: 'rejected', reason: 'Targeted command requires a bounded semantic bulk selector.' };
    }
    const binding = input.value.slice(1);
    if (!BATCH_LOCAL_BINDING_PATTERN.test(binding)) {
        return {
            status: 'rejected',
            reason:
                input.value.length <= MAX_QUOTED_REFERENCE_LENGTH
                    ? `Malformed batch-local target reference: ${input.value}`
                    : 'Malformed batch-local target reference.',
        };
    }
    const producer = input.producersByBinding.get(binding);
    if (
        producer === undefined ||
        !producer.capabilities.includes(input.targetRule.capability) ||
        !dependsTransitivelyOn(input.item, producer.itemId, input.itemsById)
    ) {
        return {
            status: 'rejected',
            reason: `Batch-local target ${input.value} requires an earlier bounded producer dependency.`,
        };
    }
    return [input.value];
}

function readDirectTargetStableIds(
    value: unknown,
    targetRule: ExecutableAppActionTargetRule
): string[] | RejectedCompilation {
    if (targetRule.cardinality === 'many') {
        const parsedIds = parseIdList(value, `Direct command target ${targetRule.argument}`);
        if ('status' in parsedIds) {
            return parsedIds;
        }
        if (parsedIds.length === 0) {
            return {
                status: 'rejected',
                reason: `Direct command target ${targetRule.argument} must contain bounded stable IDs.`,
            };
        }
        return parsedIds;
    }
    if (isSafeId(value)) {
        return [value];
    }
    return {
        status: 'rejected',
        reason: `Direct command target ${targetRule.argument} must be one bounded stable ID.`,
    };
}

function readDirectTargetDependencyIds(input: {
    item: SemanticCommandListItem;
    stableIdsByArgument: ReadonlyMap<string, readonly string[]>;
    targetRule: ExecutableAppActionTargetRule;
}): readonly string[] {
    if (input.targetRule.dependsOn === undefined) {
        return [];
    }
    const knownDependencyIds = input.stableIdsByArgument.get(input.targetRule.dependsOn);
    if (knownDependencyIds !== undefined) {
        return knownDependencyIds;
    }
    const dependencyValue = input.item.arguments[input.targetRule.dependsOn];
    if (typeof dependencyValue === 'string' && !dependencyValue.startsWith('$')) {
        return [dependencyValue];
    }
    if (Array.isArray(dependencyValue) && dependencyValue.every(isSafeId)) {
        return dependencyValue;
    }
    return [];
}

function isEligibleDirectTarget(input: {
    context: ProjectContext;
    dependencyIds: readonly string[];
    stableIds: readonly string[];
    targetRule: ExecutableAppActionTargetRule;
}): boolean {
    return input.stableIds.every((stableId) =>
        (input.dependencyIds.length === 0 ? [undefined] : input.dependencyIds).every((dependencyId) =>
            isAgentReferenceCapabilityCandidate({
                capability: input.targetRule.capability,
                context: input.context,
                dependencyId,
                id: stableId,
            })
        )
    );
}

function readDirectTargetDistinctIds(input: {
    item: SemanticCommandListItem;
    stableIdsByArgument: ReadonlyMap<string, readonly string[]>;
    targetRule: ExecutableAppActionTargetRule;
}): readonly string[] {
    if (input.targetRule.distinctFrom === undefined) {
        return [];
    }
    const knownDistinctIds = input.stableIdsByArgument.get(input.targetRule.distinctFrom);
    if (knownDistinctIds !== undefined) {
        return knownDistinctIds;
    }
    const distinctValue = input.item.arguments[input.targetRule.distinctFrom];
    if (isSafeId(distinctValue)) {
        return [distinctValue];
    }
    return [];
}

type AdmittedTargetRule =
    | { status: 'accepted'; stableIds: string[]; directTarget?: ArbitraryCommandListDirectTargetEvidence }
    | RejectedCompilation;

type AdmitTargetRuleValueInput = {
    context: ProjectContext;
    item: SemanticCommandListItem;
    itemsById: ReadonlyMap<string, SemanticCommandListItem>;
    producersByBinding: ReadonlyMap<string, DeclaredBatchLocalProducer>;
    selectorArgument?: string;
    admittedMidiEditClipId?: string;
    stableIdsByArgument: ReadonlyMap<string, readonly string[]>;
    targetRule: ExecutableAppActionTargetRule;
};

function admitTargetRuleValue(input: AdmitTargetRuleValueInput): AdmittedTargetRule {
    const { targetRule } = input;
    const value = input.item.arguments[targetRule.argument];
    if (typeof value === 'string' && value.startsWith('$')) {
        const batchLocalStableIds = readBatchLocalTargetStableIds({
            item: input.item,
            itemsById: input.itemsById,
            producersByBinding: input.producersByBinding,
            targetRule,
            value,
        });
        if ('status' in batchLocalStableIds) {
            return batchLocalStableIds;
        }
        return { status: 'accepted', stableIds: batchLocalStableIds };
    }
    if (
        targetRule.capability === 'device-parameter' &&
        resolvesBatchLocalDeviceParameterTarget({
            dependencyArgument: targetRule.dependsOn,
            item: input.item,
            itemsById: input.itemsById,
            parameterId: value,
            producersByBinding: input.producersByBinding,
        })
    ) {
        return { status: 'accepted', stableIds: [value as string] };
    }
    if (!hasBoundedDirectTarget(input, targetRule.argument, value)) {
        return { status: 'rejected', reason: 'Targeted command requires a bounded semantic bulk selector.' };
    }
    return admitDirectTargetRuleValue(input, targetRule, value);
}

function admitDirectTargetRuleValue(
    input: AdmitTargetRuleValueInput,
    targetRule: ExecutableAppActionTargetRule,
    value: unknown
): AdmittedTargetRule {
    const stableIds = readDirectTargetStableIds(value, targetRule);
    if ('status' in stableIds) {
        return stableIds;
    }
    const dependencyIds = readDirectTargetDependencyIds({
        item: input.item,
        stableIdsByArgument: input.stableIdsByArgument,
        targetRule,
    });
    if (
        targetRule.dependsOn !== undefined &&
        dependencyIds.length === 0 &&
        CAPABILITIES_REQUIRING_CONCRETE_DEPENDENCY.has(targetRule.capability)
    ) {
        return {
            status: 'rejected',
            reason: `Direct command target ${targetRule.argument} has no immutable dependency boundary.`,
        };
    }
    if (
        !isEligibleDirectTarget({
            context: input.context,
            dependencyIds,
            stableIds,
            targetRule,
        })
    ) {
        return {
            status: 'rejected',
            reason: `Direct command target ${targetRule.argument} is outside the command capability contract.`,
        };
    }
    const distinctIds = readDirectTargetDistinctIds({
        item: input.item,
        stableIdsByArgument: input.stableIdsByArgument,
        targetRule,
    });
    if (stableIds.some((stableId) => distinctIds.includes(stableId))) {
        return {
            status: 'rejected',
            reason: `Direct command target ${targetRule.argument} violates the distinct target contract.`,
        };
    }
    return {
        status: 'accepted',
        stableIds,
        directTarget: {
            argument: targetRule.argument,
            capability: targetRule.capability,
            cardinality: targetRule.cardinality === 'many' ? 'many' : 'one',
            stableIds,
        },
    };
}

export function admitCommandListTargets(input: AdmitCommandListTargetsInput):
    | { status: 'accepted'; directTargets: ArbitraryCommandListDirectTargetEvidence[] }
    | RejectedCompilation {
    const directTargets: ArbitraryCommandListDirectTargetEvidence[] = [];
    const stableIdsByArgument = new Map<string, readonly string[]>();
    if (input.selectorArgument !== undefined && input.selectorStableIds !== undefined) {
        stableIdsByArgument.set(input.selectorArgument, input.selectorStableIds);
    }
    for (const targetRule of input.targetRules) {
        if (targetRule.argument === input.selectorArgument) {
            continue;
        }
        const value = input.item.arguments[targetRule.argument];
        if (value === undefined && targetRule.optional) {
            continue;
        }
        const admission = admitTargetRuleValue({
            context: input.context,
            item: input.item,
            itemsById: input.itemsById,
            producersByBinding: input.producersByBinding,
            selectorArgument: input.selectorArgument,
            admittedMidiEditClipId: input.admittedMidiEditClipId,
            stableIdsByArgument,
            targetRule,
        });
        if (admission.status === 'rejected') {
            return admission;
        }
        stableIdsByArgument.set(targetRule.argument, admission.stableIds);
        if (admission.directTarget !== undefined) {
            directTargets.push(admission.directTarget);
        }
    }
    return { status: 'accepted', directTargets };
}
