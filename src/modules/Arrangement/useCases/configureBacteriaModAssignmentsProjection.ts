import { bacteriaModAssignmentsProjection } from '../services/bacteriaModAssignmentsProjection';

/**
 * Fill the Bacteria modulation projection the freeze signature reads. Called
 * by the composition root (`#/app/registerDeviceEnginePorts`) with the
 * Bacteria module's public resolver, and by specs that compute freeze source
 * signatures.
 */
export function configureBacteriaModAssignmentsProjection(
    projection: Parameters<typeof bacteriaModAssignmentsProjection.configure>[0]
): void {
    bacteriaModAssignmentsProjection.configure(projection);
}
