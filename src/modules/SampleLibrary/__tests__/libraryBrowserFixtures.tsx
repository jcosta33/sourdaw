import { render as renderTestingLibrary } from '@testing-library/react';
import { vi, type Mock } from 'vitest';

import type { LibraryBrowser } from '../presentations/views/LibraryBrowser';
import { LibrarySourceBpmDraftsProvider } from '../presentations/views/LibrarySourceBpmDrafts';
import { embeddingStore } from '../stores/embeddingStore';
import { setSearchQuery, type LibraryState } from '../stores/libraryStore';

export const render = (ui: React.ReactElement) => renderTestingLibrary(ui, { wrapper: LibrarySourceBpmDraftsProvider });

type Preview = React.ComponentProps<typeof LibraryBrowser>['preview'];

type LibraryBrowserMocks = {
    libraryState: LibraryState | undefined;
    cueAvailability: 'available' | 'stereo' | 'native' | 'unavailable';
    executeUserAppAction: ReturnType<typeof vi.fn>;
    isNativeSampleLibraryRuntimeAvailable: ReturnType<typeof vi.fn>;
    notifyUser: ReturnType<typeof vi.fn>;
    preview: {
        playingId: string | null;
        gain: number;
        setGain: Mock<(gain: number) => void>;
        prepareSync: Mock<Preview['prepareSync']>;
        begin: Mock<Preview['begin']>;
        play: Mock<NonNullable<ReturnType<Preview['begin']>>['play']>;
        playFile: Mock<NonNullable<ReturnType<Preview['begin']>>['playFile']>;
        stop: Mock<() => void>;
        auditioned: Preview['auditioned'];
        playheadSeconds: Preview['playheadSeconds'];
    };
    projectSpatialMap: ReturnType<typeof vi.fn>;
    readNativeLibrarySampleFile: ReturnType<typeof vi.fn>;
    getCachedAudioBuffer: Mock<(input: { bufferId: string }) => AudioBuffer | null>;
    ensureFactorySampleBuffer: Mock<
        (input: {
            sampleId: string;
        }) => Promise<
            { status: 'resolved'; buffer: AudioBuffer } | { status: 'unavailable' } | { status: 'not-factory' }
        >
    >;
};

export const mocks = vi.hoisted((): LibraryBrowserMocks => ({
    libraryState: undefined,
    cueAvailability: 'stereo',
    executeUserAppAction: vi.fn().mockResolvedValue(undefined),
    isNativeSampleLibraryRuntimeAvailable: vi.fn(),
    notifyUser: vi.fn(),
    preview: {
        playingId: null,
        gain: 0.7,
        setGain: vi.fn(),
        prepareSync: vi.fn<Preview['prepareSync']>(),
        begin: vi.fn<Preview['begin']>(),
        play: vi.fn<NonNullable<ReturnType<Preview['begin']>>['play']>(),
        playFile: vi.fn<NonNullable<ReturnType<Preview['begin']>>['playFile']>(),
        stop: vi.fn<() => void>(),
        auditioned: null,
        playheadSeconds: () => null,
    },
    projectSpatialMap: vi.fn(),
    readNativeLibrarySampleFile: vi.fn(),
    getCachedAudioBuffer: vi.fn<(input: { bufferId: string }) => AudioBuffer | null>(),
    ensureFactorySampleBuffer: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    readAudioEngine: () => ({
        subscribeCueAvailability: () => () => {},
        getCueAvailability: () => mocks.cueAvailability,
    }),
    cacheAudioBuffer: vi.fn(),
    getAudioContext: vi.fn(),
    getCachedAudioBuffer: mocks.getCachedAudioBuffer,
    restoreUnpinnedAudioBuffersFromIdb: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: mocks.executeUserAppAction,
}));

vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn((_store, defaultValue) =>
        typeof defaultValue === 'string' ? defaultValue : (mocks.libraryState ?? defaultValue)
    ),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: mocks.notifyUser,
}));

vi.mock('../useCases/isNativeSampleLibraryRuntimeAvailable', () => ({
    isNativeSampleLibraryRuntimeAvailable: mocks.isNativeSampleLibraryRuntimeAvailable,
}));

vi.mock('../useCases/readNativeLibrarySampleFile', () => ({
    readNativeLibrarySampleFile: mocks.readNativeLibrarySampleFile,
}));

vi.mock('../useCases/ensureFactorySampleBuffer', () => ({
    ensureFactorySampleBuffer: mocks.ensureFactorySampleBuffer,
}));

vi.mock('../useCases/projectSpatialMap', () => ({
    projectSpatialMap: mocks.projectSpatialMap,
}));

// Canvas-based renderer â€” irrelevant to these assertions and not jsdom-safe.
vi.mock('../presentations/views/SpatialMapRenderer', () => ({
    SpatialMapRenderer: () => <div data-testid="spatial-map-renderer" />,
}));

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
