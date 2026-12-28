import { locallyEditedExternalInstances } from './acceptedExternalPluginStates';
import { type CarriedExternalPluginState } from './carriedExternalPluginStates';
import { clearExternalPluginRestoreFailure } from './clearExternalPluginRestoreFailure';
import { dropUnpublishedLoad } from './dropUnpublishedLoad';
import {
    externalPluginActivationOutcomes,
    externalPluginActivationTasks,
    overtakenExternalPluginActivations,
    type ExternalPluginActivationResult,
    type HeldPluginLoad,
    type HostedAdoptionWitness,
    type OvertakenExternalPluginActivation,
} from './externalPluginActivationTasks';
import { releaseConsumedCarry } from './releaseConsumedCarry';

/**
 * A superseded task is kept for the rebuild that overtook it, and only the generation's clear removes
 * it. A rebuild whose unload rejected never clears and leaves the instance loaded, so the next
 * activation takes the task's place and settles the instance by what the task left on it.
 */
function takeOvertakenActivation(instanceId: string): OvertakenExternalPluginActivation | undefined {
    const task = externalPluginActivationTasks.get(instanceId);
    const overtaken = task === undefined ? undefined : overtakenExternalPluginActivations.get(task);
    if (overtaken === undefined) {
        return undefined;
    }
    externalPluginActivationTasks.delete(instanceId);
    externalPluginActivationOutcomes.delete(instanceId);
    return overtaken;
}

/**
 * The plugin accepted the carry before the rebuild overtook its activation, so the carry is its state:
 * the carry is consumed and the instance answers as that activation would have.
 */
function settleAcceptedCarry(
    instanceId: string,
    carried: CarriedExternalPluginState,
    attachment: ExternalPluginActivationResult
): void {
    clearExternalPluginRestoreFailure(instanceId);
    locallyEditedExternalInstances.add(instanceId);
    releaseConsumedCarry(instanceId, carried);
    externalPluginActivationOutcomes.set(instanceId, attachment);
}

type OvertakenSettlement = Readonly<{
    /** The instance an overtaken load left unpublished, for this activation to go on with. */
    heldLoad: HeldPluginLoad | null;
    adoptedFor?: HostedAdoptionWitness;
    /** A published instance the overtaken activation applied no state to. */
    chunkUnapplied: boolean;
}>;

/**
 * Newest user state wins over what an overtaken activation left: a failed load loads afresh, a held load
 * goes on as this activation's own (carry, then chunk), an accepted carry stands, and a published
 * instance with no state applied retries the chunk.
 */
export function settleOvertakenActivation(instanceId: string): OvertakenSettlement {
    const overtaken = takeOvertakenActivation(instanceId);
    if (overtaken === undefined) {
        return { heldLoad: null, chunkUnapplied: false };
    }
    if (overtaken.left === 'accepted-carry') {
        settleAcceptedCarry(instanceId, overtaken.carried, overtaken.attachment);
        return { heldLoad: null, chunkUnapplied: false };
    }
    if (overtaken.left === 'published') {
        return { heldLoad: null, chunkUnapplied: true };
    }
    if (overtaken.load === null) {
        dropUnpublishedLoad(instanceId);
    }
    return { heldLoad: overtaken.load, adoptedFor: overtaken.adoptedFor, chunkUnapplied: false };
}
