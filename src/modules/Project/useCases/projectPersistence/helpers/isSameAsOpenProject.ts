import { logger } from '#/infra/logger/appLogger';
import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';
import { canonicalJson } from '#/utils/canonicalDigest';

import { type ProjectData } from '../../../models/ProjectData';
import { buildProjectData } from '../fileIO/buildProjectData';

import { type HydratableProjectData } from './isHydratableProjectData';

/**
 * Left out: identity (`projectId`, `createdAt`), the save time (`updatedAt`) and the embedded
 * audio field, which the caller has already found empty.
 */
function projectContent({ audioBuffers: _audio, meta, ...content }: ProjectData | HydratableProjectData): string {
    const { projectId: _projectId, createdAt: _createdAt, updatedAt: _updatedAt, ...namedMeta } = meta;
    // Through JSON first, as a stored snapshot has been: it drops keys that hold `undefined`.
    const json = JSON.stringify({ ...content, meta: namedMeta });
    const serialized: unknown = JSON.parse(json);
    return canonicalJson(serialized);
}

/**
 * A new project is saved without the MIDI coordinate stamp and every load adds it (MIDI
 * `migrateAbsoluteMidiNotes`), so it may be assumed only where that migration could move no note.
 */
function assumeLoadStamp(stored: HydratableProjectData): HydratableProjectData {
    const { midi, arrangement } = stored;
    if (!midi || midi.noteCoordinateFormat !== undefined) {
        return stored;
    }
    const couldMoveANote = arrangement.tracks.some((track) =>
        track.clips.some((clip) => {
            const notes = midi.notesByClipId[clip.id] ?? clip.notes ?? [];
            const length = clip.endBeat - clip.startBeat;
            return clip.startBeat !== 0 && notes.some((note) => note.startBeat >= length);
        })
    );
    if (couldMoveANote) {
        return stored;
    }
    return { ...stored, midi: { ...midi, noteCoordinateFormat: 'clip-relative' } };
}

/** Whether the open project holds what a stored snapshot holds. Anything that cannot be told is a difference. */
export async function isSameAsOpenProject(stored: HydratableProjectData): Promise<boolean> {
    // Named saves write no audio. A record that embeds some is from an earlier build and may hold
    // the only copy of it, so it is kept.
    if (Object.keys(stored.audioBuffers ?? {}).length > 0) {
        return false;
    }
    try {
        // Naming the revision keeps the builder from writing the live arrangement back first.
        flushAutomergeStorageWrites();
        const open = await buildProjectData({ preparedRevision: captureProjectRevision() });
        return open !== null && projectContent(open.data) === projectContent(assumeLoadStamp(stored));
    } catch (error) {
        logger.warn('[openSharedProject] The kept copy could not be compared with the shared project:', error);
        return false;
    }
}
