import { logger } from '#/infra/logger/appLogger';

import {
    computeRecoverableFrameCount,
    isRecoverableTakeExpired,
    parseRecordingCrswapId,
    parseRecordingMetaId,
    parseRecordingTempId,
    recordingMetaFileName,
    recordingPcmFileName,
} from '../../models/RecordingRecovery';

import { isHeldRecordingName } from './isHeldRecordingName';
import { readRecordingTakeMetadata } from './readRecordingTakeMetadata';
import { withRecordingTakeLockIfAvailable } from './withRecordingTakeLockIfAvailable';

/**
 * Remove unrecoverable `rec-tmp-*` artifacts left behind by a crashed or
 * force-quit run, while sparing any take held by an active session (this tab
 * or another tab holding its Web Lock) and sparing valid, non-expired,
 * non-empty takes so crash recovery can surface them.
 */
export function sweepAbandonedRecordingTempFilesOnce(): void {
    if (sweepStarted) {
        return;
    }
    sweepStarted = true;
    void sweep().catch((error: unknown) => {
        logger.debug('Recording temp file sweep failed', error);
    });
}

let sweepStarted = false;

async function fileExists(root: FileSystemDirectoryHandle, name: string): Promise<boolean> {
    if (typeof (root as Partial<FileSystemDirectoryHandle>).getFileHandle !== 'function') {
        return false;
    }
    try {
        await root.getFileHandle(name);
        return true;
    } catch {
        return false;
    }
}

async function tryRemoveEntry(root: FileSystemDirectoryHandle, name: string, removed: string[]): Promise<void> {
    try {
        await root.removeEntry(name);
        removed.push(name);
    } catch (error: unknown) {
        logger.debug(`Leftover recording temp file ${name} could not be swept`, error);
    }
}

async function isRecoverablePcmEntry(
    root: FileSystemDirectoryHandle,
    handle: FileSystemFileHandle,
    takeId: string
): Promise<boolean> {
    const meta = await readRecordingTakeMetadata(takeId, root);
    if (!meta || meta.takeId !== takeId) {
        return false;
    }
    if (isRecoverableTakeExpired(meta.startedAtMs, Date.now())) {
        return false;
    }
    if (typeof (handle as Partial<FileSystemFileHandle>).getFile !== 'function') {
        return false;
    }
    try {
        const file = await handle.getFile();
        return computeRecoverableFrameCount(file.size, meta.channelCount) > 0;
    } catch {
        return false;
    }
}

async function sweepPcmEntry(input: {
    root: FileSystemDirectoryHandle;
    name: string;
    handle: FileSystemFileHandle;
    takeId: string;
    removed: string[];
}): Promise<void> {
    const { root, name, handle, takeId, removed } = input;
    if (isHeldRecordingName(name)) {
        return;
    }
    await withRecordingTakeLockIfAvailable(takeId, async () => {
        if (isHeldRecordingName(name)) {
            return;
        }
        if (await isRecoverablePcmEntry(root, handle, takeId)) {
            return;
        }
        await tryRemoveEntry(root, name, removed);
        const metaName = recordingMetaFileName(takeId);
        if (await fileExists(root, metaName)) {
            await tryRemoveEntry(root, metaName, removed);
        }
    });
}

async function sweepCrswapEntry(
    root: FileSystemDirectoryHandle,
    name: string,
    takeId: string,
    removed: string[]
): Promise<void> {
    const pairedPcm = recordingPcmFileName(takeId);
    if (isHeldRecordingName(pairedPcm)) {
        return;
    }
    await withRecordingTakeLockIfAvailable(takeId, async () => {
        if (isHeldRecordingName(pairedPcm)) {
            return;
        }
        await tryRemoveEntry(root, name, removed);
    });
}

async function sweepOrphanMetaEntry(
    root: FileSystemDirectoryHandle,
    name: string,
    takeId: string,
    removed: string[]
): Promise<void> {
    const pairedPcm = recordingPcmFileName(takeId);
    if (isHeldRecordingName(pairedPcm)) {
        return;
    }
    await withRecordingTakeLockIfAvailable(takeId, async () => {
        if (isHeldRecordingName(pairedPcm)) {
            return;
        }
        if (!(await fileExists(root, pairedPcm))) {
            await tryRemoveEntry(root, name, removed);
        }
    });
}

async function sweep(): Promise<string[]> {
    const storage: Partial<StorageManager> | undefined =
        typeof navigator === 'undefined' ? undefined : navigator.storage;
    if (!storage || typeof storage.getDirectory !== 'function') {
        return [];
    }
    const root = await storage.getDirectory();
    if (typeof Reflect.get(root, Symbol.asyncIterator) !== 'function') {
        return [];
    }
    const removed: string[] = [];
    for await (const [name, handle] of root as AsyncIterable<
        [string, FileSystemFileHandle | FileSystemDirectoryHandle]
    >) {
        if (handle.kind !== 'file') {
            continue;
        }
        const pcmId = parseRecordingTempId(name);
        if (pcmId !== null) {
            await sweepPcmEntry({ root, name, handle, takeId: pcmId, removed });
            continue;
        }
        const crswapId = parseRecordingCrswapId(name);
        if (crswapId !== null) {
            await sweepCrswapEntry(root, name, crswapId, removed);
            continue;
        }
        const metaId = parseRecordingMetaId(name);
        if (metaId !== null) {
            await sweepOrphanMetaEntry(root, name, metaId, removed);
        }
    }
    return removed;
}
