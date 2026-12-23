import { logger } from '#/infra/logger/appLogger';
import { desktopSaveDialog, isDesktopRuntime } from '#/utils/desktopBridge';
import { downloadBlob } from '#/utils/downloadFile';

import { PROJECT_FILE_EXTENSION, type ProjectData } from '../../models/ProjectData';
import { saveProjectToFile } from '../nativeProjectFiles/saveProjectToFile';

import { serializeProjectFile } from './serializeProjectFile';

type WindowWithFilePicker = Window & {
    showSaveFilePicker: (opts: {
        suggestedName?: string;
        types?: Array<{ description: string; accept: Record<string, string[]> }>;
    }) => Promise<FileSystemFileHandle>;
};

type DownloadProjectFileInput = {
    data: ProjectData;
    shouldWrite: () => boolean;
};

export type DownloadProjectFileOutcome =
    { status: 'written'; fileName: string } | { status: 'cancelled' } | { status: 'rejected-stale' };

const REJECTED_STALE = { status: 'rejected-stale' } as const;
const CANCELLED = { status: 'cancelled' } as const;

/** Show the browser's save picker. `null` when this browser has none that works,
 * so the caller downloads through an anchor instead. */
async function pickSaveFile(suggestedName: string): Promise<FileSystemFileHandle | typeof CANCELLED | null> {
    if (!('showSaveFilePicker' in window)) {
        return null;
    }
    try {
        return await (window as WindowWithFilePicker).showSaveFilePicker({
            suggestedName,
            types: [
                {
                    description: 'Sourdaw Project',
                    accept: { 'application/json': [PROJECT_FILE_EXTENSION] },
                },
            ],
        });
    } catch (error) {
        // User cancelled
        if (error instanceof Error && error.name === 'AbortError') {
            return CANCELLED;
        }
        logger.warn('showSaveFilePicker failed, falling back to anchor download:', error);
        return null;
    }
}

/** Write to the file the user chose. A failure here is a failed export, never a
 * cancel and never a reason to download somewhere else. */
async function writeChosenFile(
    handle: FileSystemFileHandle,
    blob: Blob,
    shouldWrite: () => boolean
): Promise<DownloadProjectFileOutcome> {
    if (!shouldWrite()) {
        return REJECTED_STALE;
    }
    const writable = await handle.createWritable();
    if (!shouldWrite()) {
        await writable.abort();
        return REJECTED_STALE;
    }
    await writable.write(blob);
    if (!shouldWrite()) {
        await writable.abort();
        return REJECTED_STALE;
    }
    await writable.close();
    return { status: 'written', fileName: handle.name };
}

/**
 * Download a project as a .sourdaw file.
 * Uses the native save dialog for desktop, and File System Access API for web (with anchor fallback).
 */
export async function downloadProjectFile({
    data,
    shouldWrite,
}: DownloadProjectFileInput): Promise<DownloadProjectFileOutcome> {
    if (!shouldWrite()) {
        return REJECTED_STALE;
    }
    const safeName = data.meta.name.replaceAll(/[^a-zA-Z0-9_-]/g, '_');
    const filename = `${safeName}.sourdaw`;

    if (isDesktopRuntime()) {
        const filePath = await desktopSaveDialog({
            defaultPath: filename,
            filters: [{ name: 'Sourdaw Project', extensions: ['sourdaw'] }],
        });
        if (!filePath) {
            return CANCELLED;
        }
        if (!shouldWrite()) {
            return REJECTED_STALE;
        }
        await saveProjectToFile(filePath, data);
        return { status: 'written', fileName: filePath.split(/[/\\]/).at(-1) ?? filePath };
    }

    // Before the picker: a project no file can hold should not ask where to put one.
    const blob = new Blob([serializeProjectFile(data)], { type: 'application/json' });

    const picked = await pickSaveFile(filename);
    if (picked !== null) {
        if ('status' in picked) {
            return picked;
        }
        return writeChosenFile(picked, blob, shouldWrite);
    }

    // Fallback: anchor download
    if (!shouldWrite()) {
        return REJECTED_STALE;
    }
    downloadBlob(blob, filename);
    return { status: 'written', fileName: filename };
}
