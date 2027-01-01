import {
    parseRecordingTakeMetadata,
    recordingMetaFileName,
    type RecordingTakeMetadata,
} from '../../models/RecordingRecovery';

/** Read and validate a take's OPFS recovery metadata file, returning `null` if missing or invalid. */
export async function readRecordingTakeMetadata(
    takeId: string,
    providedRoot?: FileSystemDirectoryHandle
): Promise<RecordingTakeMetadata | null> {
    let root = providedRoot;
    if (!root) {
        const storage: Partial<StorageManager> | undefined =
            typeof navigator === 'undefined' ? undefined : navigator.storage;
        if (!storage || typeof storage.getDirectory !== 'function') {
            return null;
        }
        root = await storage.getDirectory();
    }
    if (typeof (root as Partial<FileSystemDirectoryHandle>).getFileHandle !== 'function') {
        return null;
    }
    try {
        const handle = await root.getFileHandle(recordingMetaFileName(takeId));
        const file = await handle.getFile();
        const parsed: unknown = JSON.parse(await file.text());
        return parseRecordingTakeMetadata(parsed);
    } catch {
        return null;
    }
}
