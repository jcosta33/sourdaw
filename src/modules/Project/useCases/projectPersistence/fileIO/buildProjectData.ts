import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';

import { type ProjectData } from '../../../models/ProjectData';

import { captureProjectSnapshot } from './captureProjectSnapshot';

/** Result of serializing the live project: the `ProjectData` snapshot, the
 * referenced audio ids that must remain durable, and the count that could not
 * be embedded. */
export type BuiltProjectData = {
    data: ProjectData;
    missingBufferCount: number;
    requiredAudioBufferIds: readonly string[];
    snapshotRevision: string;
};

type BuildProjectDataInput = {
    /** A built project never carries audio; only the `.sourdaw` export packs it,
     * through `embedProjectAudio`. */
    includeAudioBuffers?: false;
    /** Save supplies the committed arrangement and timestamp revision. */
    preparedRevision?: string;
};

function readBuiltProjectData(preparedRevision: string | undefined): BuiltProjectData | null {
    const capture = captureProjectSnapshot(preparedRevision);
    if (capture.status === 'refused') {
        return null;
    }
    const { data, snapshotRevision, audioBufferIds } = capture.snapshot;
    // The capture's own flush can queue another write (Knead rebuilds its store
    // from the tracks slot as that commits); refuse the revision it left behind.
    flushAutomergeStorageWrites();
    if (agentProjectRepairStateStore.value !== null || captureProjectRevision() !== snapshotRevision) {
        return null;
    }
    return { data, missingBufferCount: 0, requiredAudioBufferIds: audioBufferIds, snapshotRevision };
}

/**
 * The project without audio, for Save and the DAWproject and agent readers.
 * Resolves `null` when there is no live project to read, or when it moved off
 * the revision it was read at, so callers can no-op rather than write a
 * malformed or mixed blob.
 */
export function buildProjectData({ preparedRevision }: BuildProjectDataInput = {}): Promise<BuiltProjectData | null> {
    return new Promise((resolve) => {
        resolve(readBuiltProjectData(preparedRevision));
    });
}
