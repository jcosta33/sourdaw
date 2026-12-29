import { batchStoreUpdates } from '#/infra/store/createStore';
import { canonicalizeGrooveConsumerId } from '#/modules/MIDI/stores';
import { getScopedGrooveConsumerId } from '#/modules/MIDI/useCases';

import { readYeastRack, writeYeastRackForDevice } from '../stores/yeastStore';

import { YEAST_GROOVE_OWNER_ID } from './getYeastGrooveAssignment';
import { readYeastGrooveAssignments } from './readYeastGrooveAssignments';
import { removeYeastGrooveAssignments } from './removeYeastGrooveAssignments';
import { restoreYeastGrooveAssignments } from './restoreYeastGrooveAssignments';

type GrooveProcessorCopy = { readonly sourceProcessorId: string; readonly targetProcessorId: string };

function copiedGrooveAssignments({ sourceProcessorId, targetProcessorId }: GrooveProcessorCopy) {
    const sourceCanonicalId = canonicalizeGrooveConsumerId(sourceProcessorId);
    const targetCanonicalId = canonicalizeGrooveConsumerId(targetProcessorId);
    if (!sourceCanonicalId || !targetCanonicalId) {
        return [];
    }
    const sourceScopedId = getScopedGrooveConsumerId({ ownerId: YEAST_GROOVE_OWNER_ID, localId: sourceProcessorId });
    const targetScopedId = getScopedGrooveConsumerId({ ownerId: YEAST_GROOVE_OWNER_ID, localId: targetProcessorId });
    return readYeastGrooveAssignments(sourceProcessorId).flatMap((assignment) => {
        if (assignment.consumerId === sourceScopedId) {
            return [{ ...assignment, consumerId: targetScopedId }];
        }
        if (assignment.consumerId === sourceCanonicalId) {
            return [{ ...assignment, consumerId: targetCanonicalId }];
        }
        return [];
    });
}

/**
 * Gives `targetDeviceId` its own copy of the rack `sourceDeviceId` holds: every processor with its
 * parameters, bypass and name, under a fresh processor id so the two racks never share an entity.
 * A rack lives in the document slot keyed by device id, so a device copied under a new id starts
 * with none. Each Groove processor's groove assignments, which live in the groove-template store
 * keyed by processor id, are re-bound under its copied processor id. Runs inside the copying
 * action's transaction. Returns the rollback that removes the copied assignments and empties the rack.
 */
export function copyYeastRack(sourceDeviceId: string, targetDeviceId: string): () => void {
    const sourceProcessors = readYeastRack(sourceDeviceId).processors;
    const processors = sourceProcessors.map((processor) => ({
        ...structuredClone(processor),
        id: `${processor.type}-${crypto.randomUUID()}`,
    }));
    if (processors.length === 0) {
        return () => undefined;
    }
    writeYeastRackForDevice(targetDeviceId, processors);
    const grooveCopies = sourceProcessors.flatMap((source, index): GrooveProcessorCopy[] => {
        const target = processors[index];
        if (source.type !== 'groove' || !target) {
            return [];
        }
        return [{ sourceProcessorId: source.id, targetProcessorId: target.id }];
    });
    const copiedAssignments = grooveCopies.flatMap(copiedGrooveAssignments);
    function rollback(): void {
        batchStoreUpdates(() => {
            for (const { targetProcessorId } of grooveCopies) {
                removeYeastGrooveAssignments(targetProcessorId);
            }
            writeYeastRackForDevice(targetDeviceId, []);
        });
    }
    try {
        restoreYeastGrooveAssignments(copiedAssignments);
    } catch (error) {
        rollback();
        throw error;
    }
    return rollback;
}
