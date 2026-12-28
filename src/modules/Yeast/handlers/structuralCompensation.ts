import { trackStore } from '#/modules/Arrangement/stores';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { readAllYeastRackEntries, yeastDeviceIdsInProjectOrder } from '../stores/yeastStore';
import { readYeastDeviceRack } from '../useCases/readYeastDeviceRack';
import { readYeastGrooveAssignments } from '../useCases/readYeastGrooveAssignments';

import { createYeastProcessorSnapshot } from './createYeastProcessorSnapshot';
import { isSameProcessorSnapshot, isSameSnapshot, RACK_WIDE_ACTION_TYPES } from './rackState';

type Add = Extract<AppAction, { type: 'addYeastProcessor' }>;
type Remove = Extract<AppAction, { type: 'removeYeastProcessor' }>;
type Structural = Add | Remove;
type Proof = { readonly forward: Structural; readonly actions: readonly AppAction[]; readonly index: number };

const witnesses = new WeakMap<Structural, Proof>();

export function rememberStructuralInverse(
    forward: Structural,
    inverse: Structural,
    context?: HandlerValidationContext
): void {
    if (context && context.actions[context.actionIndex] === forward) {
        witnesses.set(inverse, { forward, actions: context.actions, index: context.actionIndex });
    }
}

function isUnrelatedToGroove(action: AppAction): boolean {
    switch (action.type) {
        case 'assignGrooveTemplate':
        case 'restoreGrooveAssignment':
        case 'deleteGrooveTemplate':
        case 'restoreDeletedGrooveTemplate':
            return false;
        default:
            return true;
    }
}

function isSafeNeighbour(other: AppAction, index: number, proof: Proof, deviceId: string): boolean {
    if (index === proof.index) {
        return true;
    }
    if (RACK_WIDE_ACTION_TYPES.has(other.type)) {
        return false;
    }
    switch (other.type) {
        case 'addYeastProcessor':
        case 'removeYeastProcessor':
        case 'reorderYeastProcessor':
            return other.payload.deviceId !== undefined && other.payload.deviceId !== deviceId;
        case 'setYeastProcessorParam':
        case 'setYeastProcessorBypass':
        case 'setYeastArpPattern':
            if (other.payload.deviceId === undefined) {
                return false;
            }
            return (
                other.payload.deviceId !== deviceId || other.payload.processorId !== proof.forward.payload.processorId
            );
        default:
            return isUnrelatedToGroove(other);
    }
}

function hasSafeNeighbours(proof: Proof, deviceId: string): boolean {
    return proof.actions.every((other, index) => isSafeNeighbour(other, index, proof, deviceId));
}

function hasSharedGrooveIdentity(deviceId: string, processorId: string): boolean {
    const live = yeastDeviceIdsInProjectOrder().some(
        (otherId) =>
            otherId !== deviceId &&
            readYeastDeviceRack(otherId)?.processors.some((p) => p.id === processorId && p.type === 'groove')
    );
    const stored = readAllYeastRackEntries().some(
        (entry) =>
            entry.deviceId !== deviceId &&
            entry.state.processors.some((p) => p.id === processorId && p.type === 'groove')
    );
    return live || stored;
}

function matchesWitness(proof: Proof, inverse: Structural, context: HandlerValidationContext): boolean {
    return (
        context.actionIndex === context.actions.length - 1 &&
        context.actions[context.actionIndex] === inverse &&
        context.actionIndex === proof.index + 1 &&
        proof.actions[proof.index] === proof.forward &&
        proof.actions.slice(0, proof.index + 1).every((action, index) => context.actions[index] === action)
    );
}

function matchesIdentity(forward: Structural, inverse: Structural): boolean {
    const { deviceId, processorId } = forward.payload;
    return (
        Boolean(deviceId?.trim()) &&
        !deviceId?.startsWith('$') &&
        Boolean(processorId.trim()) &&
        !processorId.startsWith('$') &&
        inverse.payload.deviceId === deviceId &&
        inverse.payload.processorId === processorId
    );
}

function hasAddInverse(forward: Add, inverse: Remove, rack: NonNullable<ReturnType<typeof readYeastDeviceRack>>) {
    const expected = createYeastProcessorSnapshot(forward.payload);
    return (
        !rack.processors.some((processor) => processor.id === forward.payload.processorId) &&
        inverse.payload.expectedIndex === rack.processors.length &&
        isSameProcessorSnapshot(inverse.payload.expectedProcessor, expected)
    );
}

function hasRemoveInverse(forward: Remove, inverse: Add, rack: NonNullable<ReturnType<typeof readYeastDeviceRack>>) {
    const processorId = forward.payload.processorId;
    const processor = rack.processors[forward.payload.expectedIndex];
    const restore = inverse.payload.restore;
    return (
        restore !== undefined &&
        rack.processors.filter((entry) => entry.id === processorId).length === 1 &&
        processor?.id === processorId &&
        isSameProcessorSnapshot(processor, forward.payload.expectedProcessor) &&
        inverse.payload.type === processor.type &&
        inverse.payload.name === processor.name &&
        restore.atIndex === forward.payload.expectedIndex &&
        isSameProcessorSnapshot(restore.processor, processor) &&
        isSameSnapshot(restore.grooveAssignments ?? [], readYeastGrooveAssignments(processorId))
    );
}

function readSafeRack(proof: Proof, deviceId: string, processorId: string): ReturnType<typeof readYeastDeviceRack> {
    const owners =
        trackStore.value?.tracks.flatMap((track) => track.devices.filter((device) => device.id === deviceId)) ?? [];
    const rack = readYeastDeviceRack(deviceId);
    if (
        owners.length !== 1 ||
        owners[0]?.type !== 'yeast' ||
        !rack ||
        !hasSafeNeighbours(proof, deviceId) ||
        hasSharedGrooveIdentity(deviceId, processorId)
    ) {
        return null;
    }
    return rack;
}

function hasMatchingInverse(
    forward: Structural,
    inverse: Structural,
    rack: NonNullable<ReturnType<typeof readYeastDeviceRack>>
): boolean {
    if (forward.type === 'addYeastProcessor' && inverse.type === 'removeYeastProcessor' && !forward.payload.restore) {
        return hasAddInverse(forward, inverse, rack);
    }
    if (forward.type === 'removeYeastProcessor' && inverse.type === 'addYeastProcessor' && inverse.payload.restore) {
        return hasRemoveInverse(forward, inverse, rack);
    }
    return false;
}

export function hasStructuralCompensationProof(inverse: Structural, context?: HandlerValidationContext): boolean {
    const proof = witnesses.get(inverse);
    if (!proof || !context || !matchesWitness(proof, inverse, context) || !matchesIdentity(proof.forward, inverse)) {
        return false;
    }

    const forward = proof.forward;
    const { deviceId, processorId } = forward.payload;
    if (deviceId === undefined) {
        return false;
    }
    const rack = readSafeRack(proof, deviceId, processorId);
    if (!rack) {
        return false;
    }
    return hasMatchingInverse(forward, inverse, rack);
}
