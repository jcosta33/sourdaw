import { MAX_GUARDED_ZIP_BYTES } from '#/infra/archive/readRandomAccessZip';
import { logger } from '#/infra/logger/appLogger';
import { desktopSaveDialog, isDesktopRuntime } from '#/utils/desktopBridge';
import { downloadBlob } from '#/utils/downloadFile';

import { type PortableBundleByteSink } from '../../models/PortableProjectBundle';
import { PROJECT_FILE_EXTENSION } from '../../models/ProjectData';
import { ProjectFileTooLargeError } from '../../models/ProjectFileTooLargeError';
import { saveProjectToFile } from '../nativeProjectFiles/saveProjectToFile';

export const MAX_IN_MEMORY_EXPORT_BYTES = MAX_GUARDED_ZIP_BYTES;

type WindowWithFilePicker = Window & {
    showSaveFilePicker: (opts: {
        suggestedName?: string;
        types?: Array<{ description: string; accept: Record<string, string[]> }>;
    }) => Promise<FileSystemFileHandle>;
};

type DownloadProjectFileInput = {
    projectName: string;
    shouldWrite: () => boolean;
    writeBundle: (sink: PortableBundleByteSink, checkContinue: () => void) => Promise<void>;
};

export type DownloadProjectFileOutcome =
    { status: 'written'; fileName: string } | { status: 'cancelled' } | { status: 'rejected-stale' };

class DownloadWriteStaleError extends Error {
    override readonly name = 'DownloadWriteStaleError';
}

async function writeToPickerHandle(
    handle: FileSystemFileHandle,
    writeBundle: DownloadProjectFileInput['writeBundle'],
    shouldWrite: () => boolean,
    checkContinue: () => void
): Promise<DownloadProjectFileOutcome> {
    if (!shouldWrite()) {
        return { status: 'rejected-stale' };
    }
    const writable = await handle.createWritable();
    let closed = false;
    try {
        checkContinue();
        await writeBundle(async (chunk) => {
            checkContinue();
            await writable.write(chunk);
            checkContinue();
        }, checkContinue);
        checkContinue();
        await writable.close();
        closed = true;
        return { status: 'written', fileName: handle.name };
    } catch (error) {
        if (!closed) {
            try {
                await writable.abort();
            } catch (abortError) {
                logger.warn('[downloadProjectFile] Failed to abort writable save stream', { abortError });
            }
        }
        if (error instanceof DownloadWriteStaleError) {
            return { status: 'rejected-stale' };
        }
        throw error;
    }
}

async function openSaveFilePickerHandle(
    filename: string
): Promise<{ status: 'cancelled' } | { status: 'picked'; handle: FileSystemFileHandle | null }> {
    if (!('showSaveFilePicker' in window)) {
        return { status: 'picked', handle: null };
    }
    try {
        const handle = await (window as WindowWithFilePicker).showSaveFilePicker({
            suggestedName: filename,
            types: [
                {
                    description: 'Sourdaw Project',
                    accept: { 'application/octet-stream': [PROJECT_FILE_EXTENSION] },
                },
            ],
        });
        return { status: 'picked', handle };
    } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') {
            return { status: 'cancelled' };
        }
        logger.warn('showSaveFilePicker failed, falling back to anchor download:', error);
        return { status: 'picked', handle: null };
    }
}

async function writeToAnchorFallback(input: {
    filename: string;
    shouldWrite: () => boolean;
    checkContinue: () => void;
    writeBundle: DownloadProjectFileInput['writeBundle'];
}): Promise<DownloadProjectFileOutcome> {
    const { filename, shouldWrite, checkContinue, writeBundle } = input;
    if (!shouldWrite()) {
        return { status: 'rejected-stale' };
    }
    const parts: Uint8Array<ArrayBuffer>[] = [];
    let accumulatedBytes = 0;
    try {
        await writeBundle((chunk) => {
            checkContinue();
            accumulatedBytes += chunk.byteLength;
            if (accumulatedBytes > MAX_IN_MEMORY_EXPORT_BYTES) {
                throw new ProjectFileTooLargeError(
                    `Project export exceeds maximum archive size (${String(MAX_IN_MEMORY_EXPORT_BYTES)} bytes)`,
                    {
                        reason: 'in-memory-download',
                        limitBytes: MAX_IN_MEMORY_EXPORT_BYTES,
                        actualBytes: accumulatedBytes,
                    }
                );
            }
            parts.push(chunk);
        }, checkContinue);
    } catch (error) {
        if (error instanceof DownloadWriteStaleError) {
            return { status: 'rejected-stale' };
        }
        throw error;
    }
    if (!shouldWrite()) {
        return { status: 'rejected-stale' };
    }
    const blob = new Blob(parts, { type: 'application/octet-stream' });
    downloadBlob(blob, filename);
    return { status: 'written', fileName: filename };
}

/**
 * Download a portable `.sourdaw` project bundle.
 * Streams through the native export transaction on desktop, or directly to disk
 * via `showSaveFilePicker` on web. When the picker is unavailable or fails to
 * open, the anchor fallback buffers binary `Blob` parts up to
 * {@link MAX_IN_MEMORY_EXPORT_BYTES}.
 */
export async function downloadProjectFile({
    projectName,
    shouldWrite,
    writeBundle,
}: DownloadProjectFileInput): Promise<DownloadProjectFileOutcome> {
    if (!shouldWrite()) {
        return { status: 'rejected-stale' };
    }
    const safeName = projectName.replaceAll(/[^a-zA-Z0-9_-]/g, '_');
    const filename = `${safeName}.sourdaw`;

    if (isDesktopRuntime()) {
        const filePath = await desktopSaveDialog({
            defaultPath: filename,
            filters: [{ name: 'Sourdaw Project', extensions: ['sourdaw'] }],
        });
        if (!filePath) {
            return { status: 'cancelled' };
        }
        if (!shouldWrite()) {
            return { status: 'rejected-stale' };
        }
        const written = await saveProjectToFile(filePath, writeBundle, shouldWrite);
        if (written === 'rejected-stale') {
            return { status: 'rejected-stale' };
        }
        return { status: 'written', fileName: filePath.split(/[/\\]/).at(-1) ?? filePath };
    }

    function checkContinue(): void {
        if (!shouldWrite()) {
            throw new DownloadWriteStaleError('Project export became stale during write');
        }
    }

    const picked = await openSaveFilePickerHandle(filename);
    if (picked.status === 'cancelled') {
        return { status: 'cancelled' };
    }
    if (picked.handle !== null) {
        return writeToPickerHandle(picked.handle, writeBundle, shouldWrite, checkContinue);
    }
    return writeToAnchorFallback({ filename, shouldWrite, checkContinue, writeBundle });
}
