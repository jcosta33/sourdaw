import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { exportCachedAudioBuffers } from '#/modules/AudioEngine/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';

import { type ProjectData, type ProjectExportedAudioBuffer } from '../../../models/ProjectData';
import { syncCurrentArrangementToStore } from '../../arrangement/syncCurrentArrangementToStore';

import { captureProjectSnapshot } from './captureProjectSnapshot';

/** Result of serializing the live project: the `ProjectData` snapshot, the
 * referenced audio ids that must remain durable, and the count that could not
 * be embedded (so the export UX can warn the user). */
export type BuiltProjectData = {
    data: ProjectData;
    missingBufferCount: number;
    requiredAudioBufferIds: readonly string[];
    snapshotRevision: string;
};

type BuildProjectDataInput = {
    /**
     * Embed base64 PCM for every referenced buffer. **Opt-in**, because it is
     * ruinous by default: measured at 420 ms per minute of stereo on the main
     * thread, and `JSON.stringify` throws outright past roughly 17.5 minutes of
     * it (V8's 536,870,888-character ceiling, which is the string type rather
     * than any quota).
     *
     * Only tests pass `true` now; the portable `.sourdaw` export streams the
     * raw PCM from the audio cache, and every live path leaves it off. The
     * snapshot shape is unchanged either way; `audioBuffers` simply stays unset.
     */
    includeAudioBuffers?: boolean;
    /** Save supplies the committed arrangement and timestamp revision. */
    preparedRevision?: string;
};

/**
 * Serialize the live module stores into the canonical {@link ProjectData}
 * snapshot — the single source of truth for the named-project save snapshot
 * the recent-projects read path consumes and for the portable export, which
 * share the one serializer in {@link captureProjectSnapshot}.
 *
 * Both `exportProjectFile` and `saveProject` call this (or the snapshot
 * capture) so the two never drift: the snapshot is exactly the shape
 * `hydrateModuleStoresFromProjectData` consumes. Returns `null` when a required
 * store is unpopulated (no live project), when repair is required, or when the
 * project moved off its revision while audio was embedded, so callers can no-op
 * rather than write a malformed blob.
 */
export async function buildProjectData({
    includeAudioBuffers = false,
    preparedRevision,
}: BuildProjectDataInput = {}): Promise<BuiltProjectData | null> {
    if (preparedRevision === undefined) {
        // Save's snapshot reflects the arrangement the user sees; repair must
        // not write that synchronization into a project it refuses to save.
        if (agentProjectRepairStateStore.value !== null) {
            return null;
        }
        syncCurrentArrangementToStore();
    }

    const snapshot = captureProjectSnapshot({ preparedRevision, readLiveActiveArrangement: false });
    if (!snapshot) {
        return null;
    }

    let audioBuffers: Record<string, ProjectExportedAudioBuffer> = {};
    if (includeAudioBuffers) {
        audioBuffers = await exportCachedAudioBuffers({ bufferIds: [...snapshot.audioBufferIds] });
        flushAutomergeStorageWrites();
        if (agentProjectRepairStateStore.value !== null || captureProjectRevision() !== snapshot.snapshotRevision) {
            return null;
        }
        for (const id of snapshot.freezeOnlyBufferIds) {
            const buffer = audioBuffers[id];
            if (buffer) {
                audioBuffers[id] = { ...buffer, freezeProjectId: snapshot.data.meta.createdAt };
            }
        }
    }

    const resolvedIds = new Set(Object.keys(audioBuffers));
    const missingBufferCount = includeAudioBuffers
        ? snapshot.audioBufferIds.filter((id) => !resolvedIds.has(id)).length
        : 0;
    const data: ProjectData = {
        ...snapshot.data,
        audioBuffers: Object.keys(audioBuffers).length > 0 ? audioBuffers : undefined,
    };
    return {
        data,
        missingBufferCount,
        requiredAudioBufferIds: snapshot.audioBufferIds,
        snapshotRevision: snapshot.snapshotRevision,
    };
}
