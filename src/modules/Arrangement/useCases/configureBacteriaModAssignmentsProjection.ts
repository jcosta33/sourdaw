import { bacteriaModAssignmentsProjectionPort } from './bacteriaModAssignmentsProjectionPort';

/**
 * Fill the Bacteria modulation projection the freeze signature reads. Called
 * by the composition root (`#/app/registerDeviceEnginePorts`) with the
 * Bacteria module's public resolver.
 */
export function configureBacteriaModAssignmentsProjection(
    projection: Parameters<typeof bacteriaModAssignmentsProjectionPort.configure>[0]
): void {
    bacteriaModAssignmentsProjectionPort.configure(projection);
}
