import { type DeviceStateChunk } from '../models/Track';

/** One engine-addressed modulation row, the shape the Bacteria owner's public resolver maps to. */
export type MappedBacteriaModAssignment = { sourceId: number; targetParam: number; amount: number };

/** The Bacteria owner's decode → map projection of a device-state chunk. */
export type BacteriaModAssignmentsProjection = (
    deviceState: DeviceStateChunk | undefined
) => readonly MappedBacteriaModAssignment[] | null;

let registeredProjection: BacteriaModAssignmentsProjection | null = null;

/**
 * The Bacteria routing projection the freeze signature reads. Arrangement may
 * not import a device module, so the composition root
 * (`#/app/registerDeviceEnginePorts`) fills this once at boot, before any
 * freeze signature can be computed. It lives beside the signature service
 * because a service may not import `useCases/`; the fill is published as
 * `configureBacteriaModAssignmentsProjection` from the use-case barrel.
 */
export const bacteriaModAssignmentsProjection = {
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
                'bacteriaModAssignmentsProjection.configure: the Bacteria modulation projection differs from the registered one'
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
