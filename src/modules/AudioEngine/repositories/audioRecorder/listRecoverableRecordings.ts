import {
    computeRecoverableFrameCount,
    isRecoverableTakeExpired,
    parseRecordingMetaId,
    recordingPcmFileName,
    type RecoverableRecordingTake,
} from '../../models/RecordingRecovery';

import { isHeldRecordingName } from './isHeldRecordingName';
import { readRecordingTakeMetadata } from './readRecordingTakeMetadata';
import { withRecordingTakeLockIfAvailable } from './withRecordingTakeLockIfAvailable';

async function inspectRecoverableTake(
    root: FileSystemDirectoryHandle,
    takeId: string,
    pcmFileName: string,
    projectId: string | null | undefined
): Promise<RecoverableRecordingTake | null> {
    if (isHeldRecordingName(pcmFileName)) {
        return null;
    }
    const meta = await readRecordingTakeMetadata(takeId, root);
    if (!meta || meta.takeId !== takeId) {
        return null;
    }
    if (projectId !== undefined && meta.projectId !== projectId) {
        return null;
    }
    if (isRecoverableTakeExpired(meta.startedAtMs, Date.now())) {
        return null;
    }
    try {
        const pcmHandle = await root.getFileHandle(pcmFileName);
        const file = await pcmHandle.getFile();
        const frameCount = computeRecoverableFrameCount(file.size, meta.channelCount);
        if (frameCount <= 0) {
            return null;
        }
        return {
            ...meta,
            frameCount,
            durationSeconds: frameCount / meta.sampleRate,
            byteLength: file.size,
        };
    } catch {
        return null;
    }
}

/**
 * List unlocked, non-expired, non-empty crashed recording takes in OPFS, sorted newest-first.
 * Active takes in this tab or any other tab holding the Web Lock are excluded.
 */
export async function listRecoverableRecordings(projectId?: string | null): Promise<RecoverableRecordingTake[]> {
    const storage: Partial<StorageManager> | undefined =
        typeof navigator === 'undefined' ? undefined : navigator.storage;
    if (!storage || typeof storage.getDirectory !== 'function') {
        return [];
    }
    const root = await storage.getDirectory();
    if (typeof Reflect.get(root, Symbol.asyncIterator) !== 'function') {
        return [];
    }
    const takes: RecoverableRecordingTake[] = [];
    for await (const [name, handle] of root as AsyncIterable<
        [string, FileSystemFileHandle | FileSystemDirectoryHandle]
    >) {
        if (handle.kind !== 'file') {
            continue;
        }
        const takeId = parseRecordingMetaId(name);
        if (takeId === null) {
            continue;
        }
        const pcmFileName = recordingPcmFileName(takeId);
        if (isHeldRecordingName(pcmFileName)) {
            continue;
        }
        const probe = await withRecordingTakeLockIfAvailable(takeId, () =>
            inspectRecoverableTake(root, takeId, pcmFileName, projectId)
        );
        if (probe.acquired && probe.value !== null) {
            takes.push(probe.value);
        }
    }
    takes.sort((a, b) => b.startedAtMs - a.startedAtMs);
    return takes;
}
