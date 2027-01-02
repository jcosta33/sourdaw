export { mocks } from './libraryBrowserMocks';
import { render as renderTestingLibrary } from '@testing-library/react';
import { vi } from 'vitest';

import { mocks } from './libraryBrowserMocks';
import { LibrarySourceBpmDraftsProvider } from '../presentations/views/LibrarySourceBpmDrafts';
import { embeddingStore } from '../stores/embeddingStore';
import { setSearchQuery } from '../stores/libraryStore';

import { type LibraryState } from '../stores/libraryStore';

export const render = (ui: React.ReactElement) => renderTestingLibrary(ui, { wrapper: LibrarySourceBpmDraftsProvider });

type CreateLibraryStateInput = {
    provider: 'browser' | 'desktop';
    ext: string;
    rootRef: string;
    relativePath: string;
    displayName: string;
};

export function createLibraryState({
    provider,
    ext,
    rootRef,
    relativePath,
    displayName,
}: CreateLibraryStateInput): LibraryState {
    return {
        roots: [
            {
                id: 'root1',
                name: 'Samples',
                provider,
                rootRef,
                connectedAt: 0,
                status: 'ready',
                fileCount: 1,
                settings: { recursive: true },
            },
        ],
        samples: [
            {
                id: 'sample1',
                libraryRootId: 'root1',
                relativePath,
                displayName,
                ext,
                folder: '',
                sync: { exists: true, status: 'indexed', sizeBytes: 4 },
                format: { durationSec: 1 },
                tags: [],
                favorite: false,
            },
        ],
        folderTrees: {},
        activeRootId: 'root1',
        currentFolder: null,
        searchQuery: '',
        tagFilter: null,
        favoritesOnly: false,
        sortField: 'name',
        sortDirection: 'asc',
        scanning: false,
        scanProgress: 0,
    };
}

export function resetLibraryBrowserFixtures(): void {
    vi.clearAllMocks();
    mocks.libraryState = undefined;
    mocks.cueAvailability = 'stereo';
    mocks.isNativeSampleLibraryRuntimeAvailable.mockReturnValue(false);
    mocks.preview.playingId = null;
    mocks.getCachedAudioBuffer.mockReset();
    mocks.ensureFactorySampleBuffer.mockReset();
    mocks.ensureFactorySampleBuffer.mockResolvedValue({ status: 'unavailable' });
    let controller: AbortController | null = null;
    mocks.preview.stop.mockImplementation(() => controller?.abort());
    mocks.preview.begin.mockImplementation(() => {
        controller = new AbortController();
        const request = controller;
        return {
            signal: request.signal,
            isCurrent: () => !request.signal.aborted,
            play: mocks.preview.play,
            playFile: mocks.preview.playFile,
            stop: () => request.abort(),
        };
    });
    mocks.preview.play.mockReset();
    mocks.preview.prepareSync.mockReset();
    embeddingStore.set({ embeddings: new Map(), modelStatus: 'idle' });
    setSearchQuery('');
}
