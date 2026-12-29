import { bacteriaModAssignmentsProjectionPort } from '../../ports/bacteriaModAssignmentsProjectionPort';
import {
    createTrackFreezeSourceSignature as createPureTrackFreezeSourceSignature,
    type TrackFreezeSource,
} from '../../services/createTrackFreezeSourceSignature';

/**
 * The freeze source signature over the live project, resolving the Bacteria
 * owner's projection through its registered port only for a Bacteria chunk.
 */
export function createTrackFreezeSourceSignature(source: TrackFreezeSource): string {
    return createPureTrackFreezeSourceSignature(source, (deviceState) =>
        bacteriaModAssignmentsProjectionPort.read('createTrackFreezeSourceSignature')(deviceState)
    );
}
