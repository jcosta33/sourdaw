import { type BacteriaModAssignmentsProjection } from '../models/BacteriaModAssignmentsProjection';

let registeredProjection: BacteriaModAssignmentsProjection | null = null;

/**
 * The Bacteria routing projection the freeze signature reads. Arrangement may
 * not import a device module, so the composition root
 * (`#/app/registerDeviceEnginePorts`) fills this once at boot, before any
 * freeze signature can be computed.
 */
export const bacteriaModAssignmentsProjectionPort = {
    /**
     * Registering the identical projection again is a no-op, so a caller that
     * cannot know whether registration already ran may repeat it. A different
     * one refuses.
     */
    configure(projection: BacteriaModAssignmentsProjection): void {
        if (registeredProjection === null) {
            registeredProjection = projection;
            return;
        }
        if (registeredProjection !== projection) {
            throw new Error(
                'bacteriaModAssignmentsProjectionPort.configure: the Bacteria modulation projection differs from the registered one'
            );
        }
    },
    /**
     * The registered projection. Reading before registration throws rather
     * than answering `null`, which would silently sign every Bacteria chunk as
     * having no renderable routing.
     */
    read(caller: string): BacteriaModAssignmentsProjection {
        if (registeredProjection === null) {
            throw new Error(
                `${caller}: the Bacteria modulation projection is not registered; call registerDeviceEnginePorts() from #/app/registerDeviceEnginePorts (bootstrap does this)`
            );
        }
        return registeredProjection;
    },
};
