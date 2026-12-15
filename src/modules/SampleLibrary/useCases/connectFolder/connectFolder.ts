import { isDesktopRuntime } from '#/utils/desktopRuntime';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { basename_from_path } from '#/utils/path-basename';

import { type LibraryRoot } from '../../models/LibraryTypes';
import { canPickBrowserSampleFolder, pickBrowserSampleFolder } from '../../repositories/pickBrowserSampleFolder';
import { pickNativeSampleFolder } from '../../repositories/pickNativeSampleFolder';
import { addLibraryRoot } from '../../stores/libraryStore';

import { scanBrowserDirectory } from './scanBrowserDirectory';
import { scanNativeDirectory } from './scanNativeDirectory';

export function canConnectFolder(): boolean {
    return isDesktopRuntime() || canPickBrowserSampleFolder();
}

async function connectFolderBrowser(): Promise<string | null> {
    try {
        const handle = await pickBrowserSampleFolder();
        if (!handle) {
            return null;
        }
        const id = `lib-${crypto.randomUUID().slice(0, 12)}`;

        const root: LibraryRoot = {
            id,
            name: handle.name,
            provider: 'browser',
            rootRef: handle.name, // We'll persist the handle separately
            handle,
            connectedAt: Date.now(),
            status: 'scanning',
            fileCount: 0,
            settings: { recursive: true },
        };

        addLibraryRoot(root);

        // Start scanning in background
        void scanBrowserDirectory(root);

        return id;
    } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') {
            return null;
        }
        notifyUser('Could not access the folder. Check browser permissions and try again.', 'error');
        return null;
    }
}

async function connectFolderNative(): Promise<string | null> {
    try {
        const selected = await pickNativeSampleFolder();
        if (!selected) {
            return null;
        }

        const id = `lib-${crypto.randomUUID().slice(0, 12)}`;
        const folderName = basename_from_path(selected);

        const root: LibraryRoot = {
            id,
            name: folderName,
            provider: 'desktop',
            rootRef: selected,
            connectedAt: Date.now(),
            status: 'scanning',
            fileCount: 0,
            settings: { recursive: true },
        };

        addLibraryRoot(root);

        // Start scanning in background
        void scanNativeDirectory(root);

        return id;
    } catch {
        notifyUser('Could not open the folder picker. Try again.', 'error');
        return null;
    }
}

/**
 * Open a folder picker and connect the selected folder as a library root.
 * Returns the root ID if successful, null if cancelled.
 */
export async function connectFolder(): Promise<string | null> {
    if (isDesktopRuntime()) {
        return connectFolderNative();
    }

    return connectFolderBrowser();
}
