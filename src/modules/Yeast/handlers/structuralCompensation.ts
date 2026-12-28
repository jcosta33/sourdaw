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

function hasSafeNeighbours(proof: Proof, deviceId: string): boolean {
    return proof.actions.every((other, index) => {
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
                if (
                    other.payload.deviceId !== deviceId ||
                    other.payload.processorId !== proof.forward.payload.processorId
                ) {
                    return true;
                }
                return false;
            case 'assignGrooveTemplate':
            case 'restoreGrooveAssignment':
            case 'deleteGrooveTemplate':
            case 'restoreDeletedGrooveTemplate':
                return false;
            default:
                return true;
        }
    });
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

export function hasStructuralCompensationProof(inverse: Structural, context?: HandlerValidationContext): boolean {
    const proof = witnesses.get(inverse);
    if (
        !proof ||
        !context ||
        context.actionIndex !== context.actions.length - 1 ||
        context.actions[context.actionIndex] !== inverse ||
        context.actionIndex !== proof.index + 1 ||
        proof.actions[proof.index] !== proof.forward ||
        !proof.actions.slice(0, proof.index + 1).every((action, index) => context.actions[index] === action)
    ) {
        return false;
    }

    const forward = proof.forward;
    const { deviceId, processorId } = forward.payload;
    if (
        !deviceId?.trim() ||
        deviceId.startsWith('$') ||
        !processorId.trim() ||
        processorId.startsWith('$') ||
        inverse.payload.deviceId !== deviceId ||
        inverse.payload.processorId !== processorId
    ) {
        return false;
    }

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
        return false;
    }

    if (forward.type === 'addYeastProcessor' && inverse.type === 'removeYeastProcessor' && !forward.payload.restore) {
        const expected = createYeastProcessorSnapshot(forward.payload);
        return (
            !rack.processors.some((p) => p.id === processorId) &&
            inverse.payload.expectedIndex === rack.processors.length &&
            isSameProcessorSnapshot(inverse.payload.expectedProcessor, expected)
        );
    }
    if (forward.type === 'removeYeastProcessor' && inverse.type === 'addYeastProcessor' && inverse.payload.restore) {
        const processor = rack.processors[forward.payload.expectedIndex];
        const restore = inverse.payload.restore;
        return (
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
    return false;
}
