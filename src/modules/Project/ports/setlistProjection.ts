import { type ProjectSetlistState } from '../models/ProjectSetlistData';

/** Where a save reads the setlist state it writes into the file. */
type SetlistProjection = {
    /**
     * The live setlist state, of which the save keeps only its durable fields
     * (`name`, `items`, `autoAdvance`, `countInBars`), or `null` when there is
     * none. The save clones the items before they enter the file.
     */
    readSetlist: () => ProjectSetlistState | null;
};

let registeredProjection: SetlistProjection | null = null;

/**
 * Project may not import Setlist, which owns the setlist store, so the
 * composition root fills this once at boot, before anything can save a project.
 */
export const setlistProjection = {
    /**
     * Registering the identical projection again is a no-op, so a caller that
     * cannot know whether registration already ran may repeat it. A different
     * one refuses.
     */
    configure(projection: SetlistProjection): void {
        if (registeredProjection === null) {
            registeredProjection = projection;
            return;
        }
        if (registeredProjection.readSetlist !== projection.readSetlist) {
            throw new Error('setlistProjection.configure: the projection differs from the registered one');
        }
    },
    /**
     * The registered projection. Reading before registration throws rather
     * than answering no setlist: a save would then silently drop the musician's
     * live setlist.
     */
    read(caller: string): SetlistProjection {
        if (registeredProjection === null) {
            throw new Error(
                `${caller}: the setlist projection is not registered; call registerSupportingServicePorts() from #/app/registerSupportingServicePorts (bootstrap does this)`
            );
        }
        return registeredProjection;
    },
};
