import '../../../__tests__/libraryBrowserMocks';



import {
    mocks,
    render,
    createLibraryState,
    resetLibraryBrowserFixtures,
} from '../../../__tests__/libraryBrowserFixtures';

import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, beforeEach, it, expect } from 'vitest';
import { FACTORY_LIBRARY_ROOT_ID } from '#/modules/FactorySynthesis/useCases';
import { LibraryBrowser } from '../LibraryBrowser';

describe('LibraryBrowser', () => {
    beforeEach(resetLibraryBrowserFixtures);

    it('should preview a native-root sample through the SampleLibrary use case', async () => {
        const file = new File(['audio'], 'Kick.wav', { type: 'audio/wav' });
        mocks.isNativeSampleLibraryRuntimeAvailable.mockReturnValue(true);
        mocks.readNativeLibrarySampleFile.mockResolvedValue(file);
        mocks.libraryState = createLibraryState({
            provider: 'desktop',
            ext: 'wav',
            rootRef: '/Users/jose/Samples',
            relativePath: 'Drums/Kick.wav',
            displayName: 'Kick',
        });

        render(<LibraryBrowser preview={mocks.preview} />);

        fireEvent.click(screen.getByRole('button', { name: 'Play Kick' }));

        await waitFor(() => {
            expect(mocks.readNativeLibrarySampleFile).toHaveBeenCalledWith({
                rootPath: '/Users/jose/Samples',
                relativePath: 'Drums/Kick.wav',
                fallbackName: 'Kick',
            });
        });
        expect(mocks.preview.playFile).toHaveBeenCalledWith('sample1', file);
    });

    it('should warn before previewing risky formats in the browser runtime', async () => {
        mocks.libraryState = createLibraryState({
            provider: 'browser',
            ext: 'flac',
            rootRef: 'browser-root',
            relativePath: 'Loops/Texture.flac',
            displayName: 'Texture',
        });

        render(<LibraryBrowser preview={mocks.preview} />);

        fireEvent.click(screen.getByRole('button', { name: 'Play Texture' }));

        await waitFor(() => {
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                '"Texture" is a .flac file — your browser may not be able to preview it.',
                'warning'
            );
        });
    });
    it('should not show the browser risky-format warning in the native runtime', async () => {
        const file = new File(['audio'], 'Texture.flac', { type: 'audio/flac' });
        mocks.isNativeSampleLibraryRuntimeAvailable.mockReturnValue(true);
        mocks.readNativeLibrarySampleFile.mockResolvedValue(file);
        mocks.libraryState = createLibraryState({
            provider: 'desktop',
            ext: 'flac',
            rootRef: '/Users/jose/Samples',
            relativePath: 'Loops/Texture.flac',
            displayName: 'Texture',
        });

        render(<LibraryBrowser preview={mocks.preview} />);

        fireEvent.click(screen.getByRole('button', { name: 'Play Texture' }));

        await waitFor(() => {
            expect(mocks.preview.playFile).toHaveBeenCalledWith('sample1', file);
        });
        expect(mocks.notifyUser).not.toHaveBeenCalledWith(
            '"Texture" is a .flac file — your browser may not be able to preview it.',
            'warning'
        );
    });
    it('plays cached factory sample buffer when clicked on browser provider', async () => {
        const dummyBuffer = {
            duration: 1,
            length: 44100,
            numberOfChannels: 2,
            sampleRate: 44100,
            getChannelData: () => new Float32Array(1),
        } as unknown as AudioBuffer;
        mocks.getCachedAudioBuffer.mockReturnValue(dummyBuffer);
        mocks.isNativeSampleLibraryRuntimeAvailable.mockReturnValue(false);

        mocks.libraryState = {
            roots: [
                {
                    id: FACTORY_LIBRARY_ROOT_ID,
                    name: 'Factory Samples',
                    provider: 'browser',
                    rootRef: '',
                    connectedAt: 0,
                    status: 'ready',
                    fileCount: 1,
                    settings: { recursive: true },
                },
            ],
            samples: [
                {
                    id: 'factory-kick',
                    libraryRootId: FACTORY_LIBRARY_ROOT_ID,
                    displayName: 'Kick',
                    relativePath: 'Drums/Kick.factory',
                    ext: 'factory',
                    folder: 'Drums',
                    sync: { exists: true, status: 'analyzed', sizeBytes: 4 },
                    format: { durationSec: 1 },
                    tags: ['factory'],
                    favorite: false,
                },
            ],
            folderTrees: {},
            activeRootId: FACTORY_LIBRARY_ROOT_ID,
            currentFolder: 'Drums',
            searchQuery: '',
            tagFilter: null,
            favoritesOnly: false,
            sortField: 'name',
            sortDirection: 'asc',
            scanning: false,
            scanProgress: 0,
        };

        render(<LibraryBrowser preview={mocks.preview} />);

        // Inside a root, the crumb names the open folder as a back control to the root, and the root list is hidden.
        expect(screen.getByRole('button', { name: 'Back to Factory Samples from Drums' })).toHaveTextContent('Drums');
        expect(screen.queryByRole('button', { name: /^Library folder Factory Samples,/ })).toBeNull();

        fireEvent.click(screen.getByRole('button', { name: 'Play Kick' }));

        await waitFor(() => {
            expect(mocks.preview.play).toHaveBeenCalledWith('factory-kick', dummyBuffer);
        });
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('plays cached factory sample buffer when native desktop runtime is available', async () => {
        const dummyBuffer = {
            duration: 1,
            length: 44100,
            numberOfChannels: 2,
            sampleRate: 44100,
            getChannelData: () => new Float32Array(1),
        } as unknown as AudioBuffer;
        mocks.getCachedAudioBuffer.mockReturnValue(dummyBuffer);
        mocks.isNativeSampleLibraryRuntimeAvailable.mockReturnValue(true);

        mocks.libraryState = {
            roots: [
                {
                    id: FACTORY_LIBRARY_ROOT_ID,
                    name: 'Factory Samples',
                    provider: 'browser',
                    rootRef: '',
                    connectedAt: 0,
                    status: 'ready',
                    fileCount: 1,
                    settings: { recursive: true },
                },
            ],
            samples: [
                {
                    id: 'factory-kick',
                    libraryRootId: FACTORY_LIBRARY_ROOT_ID,
                    displayName: 'Kick',
                    relativePath: 'Drums/Kick.factory',
                    ext: 'factory',
                    folder: 'Drums',
                    sync: { exists: true, status: 'analyzed', sizeBytes: 4 },
                    format: { durationSec: 1 },
                    tags: ['factory'],
                    favorite: false,
                },
            ],
            folderTrees: {},
            activeRootId: FACTORY_LIBRARY_ROOT_ID,
            currentFolder: 'Drums',
            searchQuery: '',
            tagFilter: null,
            favoritesOnly: false,
            sortField: 'name',
            sortDirection: 'asc',
            scanning: false,
            scanProgress: 0,
        };

        render(<LibraryBrowser preview={mocks.preview} />);

        fireEvent.click(screen.getByRole('button', { name: 'Play Kick' }));

        await waitFor(() => {
            expect(mocks.preview.play).toHaveBeenCalledWith('factory-kick', dummyBuffer);
        });
        expect(mocks.readNativeLibrarySampleFile).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('retains warning for genuinely inaccessible external root on browser without directory handle', async () => {
        mocks.getCachedAudioBuffer.mockReturnValue(null);
        mocks.isNativeSampleLibraryRuntimeAvailable.mockReturnValue(false);

        mocks.libraryState = {
            roots: [
                {
                    id: 'ext1',
                    name: 'External',
                    provider: 'browser',
                    rootRef: '',
                    handle: undefined,
                    connectedAt: 0,
                    status: 'ready',
                    fileCount: 1,
                    settings: { recursive: true },
                },
            ],
            samples: [
                {
                    id: 'ext-sample',
                    libraryRootId: 'ext1',
                    displayName: 'External Sample',
                    relativePath: 'Drums/Kick.wav',
                    ext: 'wav',
                    folder: 'Drums',
                    sync: { exists: true, status: 'indexed', sizeBytes: 4 },
                    format: { durationSec: 1 },
                    tags: [],
                    favorite: false,
                },
            ],
            folderTrees: {},
            activeRootId: 'ext1',
            currentFolder: 'Drums',
            searchQuery: '',
            tagFilter: null,
            favoritesOnly: false,
            sortField: 'name',
            sortDirection: 'asc',
            scanning: false,
            scanProgress: 0,
        };

        render(<LibraryBrowser preview={mocks.preview} />);

        fireEvent.click(screen.getByRole('button', { name: 'Play External Sample' }));

        await waitFor(() => {
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                '"External Sample" can\'t be previewed — its folder is not accessible.',
                'warning'
            );
        });
        expect(mocks.preview.play).not.toHaveBeenCalled();
    });

    it('retains warning for genuinely inaccessible external root on desktop when rootRef is missing', async () => {
        mocks.getCachedAudioBuffer.mockReturnValue(null);
        mocks.isNativeSampleLibraryRuntimeAvailable.mockReturnValue(true);

        mocks.libraryState = {
            roots: [
                {
                    id: 'ext1',
                    name: 'External',
                    provider: 'desktop',
                    rootRef: '',
                    connectedAt: 0,
                    status: 'ready',
                    fileCount: 1,
                    settings: { recursive: true },
                },
            ],
            samples: [
                {
                    id: 'ext-sample',
                    libraryRootId: 'ext1',
                    displayName: 'External Sample',
                    relativePath: 'Drums/Kick.wav',
                    ext: 'wav',
                    folder: 'Drums',
                    sync: { exists: true, status: 'indexed', sizeBytes: 4 },
                    format: { durationSec: 1 },
                    tags: [],
                    favorite: false,
                },
            ],
            folderTrees: {},
            activeRootId: 'ext1',
            currentFolder: 'Drums',
            searchQuery: '',
            tagFilter: null,
            favoritesOnly: false,
            sortField: 'name',
            sortDirection: 'asc',
            scanning: false,
            scanProgress: 0,
        };

        render(<LibraryBrowser preview={mocks.preview} />);

        fireEvent.click(screen.getByRole('button', { name: 'Play External Sample' }));

        await waitFor(() => {
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                '"External Sample" can\'t be previewed — its folder is not accessible.',
                'warning'
            );
        });
        expect(mocks.preview.play).not.toHaveBeenCalled();
    });

    it('warns when no source can supply an evicted factory sample buffer', async () => {
        mocks.getCachedAudioBuffer.mockReturnValue(null);

        mocks.libraryState = {
            roots: [
                {
                    id: FACTORY_LIBRARY_ROOT_ID,
                    name: 'Factory Samples',
                    provider: 'browser',
                    rootRef: '',
                    connectedAt: 0,
                    status: 'ready',
                    fileCount: 1,
                    settings: { recursive: true },
                },
            ],
            samples: [
                {
                    id: 'factory-kick',
                    libraryRootId: FACTORY_LIBRARY_ROOT_ID,
                    displayName: 'Kick',
                    relativePath: 'Drums/Kick.factory',
                    ext: 'factory',
                    folder: 'Drums',
                    sync: { exists: true, status: 'analyzed', sizeBytes: 4 },
                    format: { durationSec: 1 },
                    tags: ['factory'],
                    favorite: false,
                },
            ],
            folderTrees: {},
            activeRootId: FACTORY_LIBRARY_ROOT_ID,
            currentFolder: 'Drums',
            searchQuery: '',
            tagFilter: null,
            favoritesOnly: false,
            sortField: 'name',
            sortDirection: 'asc',
            scanning: false,
            scanProgress: 0,
        };

        render(<LibraryBrowser preview={mocks.preview} />);

        fireEvent.click(screen.getByRole('button', { name: 'Play Kick' }));

        await waitFor(() => {
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                '"Kick" can\'t be previewed — audio buffer is not available.',
                'warning'
            );
        });
        expect(mocks.ensureFactorySampleBuffer).toHaveBeenCalledExactlyOnceWith({ sampleId: 'factory-kick' });
        expect(mocks.preview.play).not.toHaveBeenCalled();
    });

    it('plays an evicted factory sample once the library obtains its buffer', async () => {
        mocks.getCachedAudioBuffer.mockReturnValue(null);
        const restored = { duration: 1, length: 44100, numberOfChannels: 1, sampleRate: 44100 } as AudioBuffer;
        mocks.ensureFactorySampleBuffer.mockResolvedValue({ status: 'resolved', buffer: restored });

        mocks.libraryState = {
            roots: [
                {
                    id: FACTORY_LIBRARY_ROOT_ID,
                    name: 'Factory Samples',
                    provider: 'browser',
                    rootRef: '',
                    connectedAt: 0,
                    status: 'ready',
                    fileCount: 1,
                    settings: { recursive: true },
                },
            ],
            samples: [
                {
                    id: 'factory-kick',
                    libraryRootId: FACTORY_LIBRARY_ROOT_ID,
                    displayName: 'Kick',
                    relativePath: 'Drums/Kick.factory',
                    ext: 'factory',
                    folder: 'Drums',
                    sync: { exists: true, status: 'analyzed', sizeBytes: 4 },
                    format: { durationSec: 1 },
                    tags: ['factory'],
                    favorite: false,
                },
            ],
            folderTrees: {},
            activeRootId: FACTORY_LIBRARY_ROOT_ID,
            currentFolder: 'Drums',
            searchQuery: '',
            tagFilter: null,
            favoritesOnly: false,
            sortField: 'name',
            sortDirection: 'asc',
            scanning: false,
            scanProgress: 0,
        };

        render(<LibraryBrowser preview={mocks.preview} />);

        fireEvent.click(screen.getByRole('button', { name: 'Play Kick' }));

        await waitFor(() => {
            expect(mocks.preview.play).toHaveBeenCalledWith('factory-kick', restored);
        });
        expect(mocks.ensureFactorySampleBuffer).toHaveBeenCalledExactlyOnceWith({ sampleId: 'factory-kick' });
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('drops an evicted factory sample whose buffer arrives after a later preview started', async () => {
        mocks.getCachedAudioBuffer.mockReturnValue(null);
        const snareBuffer = { duration: 1, length: 44100, numberOfChannels: 1, sampleRate: 44100 } as AudioBuffer;
        const kickBuffer = { duration: 2, length: 88200, numberOfChannels: 1, sampleRate: 44100 } as AudioBuffer;
        let resolveKick: (result: { status: 'resolved'; buffer: AudioBuffer }) => void = () => undefined;
        mocks.ensureFactorySampleBuffer.mockImplementation(({ sampleId }) => {
            if (sampleId !== 'factory-kick') {
                return Promise.resolve({ status: 'resolved', buffer: snareBuffer });
            }
            return new Promise((resolve) => {
                resolveKick = resolve;
            });
        });
        const factorySample = (id: string, displayName: string) => ({
            id,
            libraryRootId: FACTORY_LIBRARY_ROOT_ID,
            displayName,
            relativePath: `Drums/${displayName}.factory`,
            ext: 'factory',
            folder: 'Drums',
            sync: { exists: true, status: 'analyzed' as const, sizeBytes: 4 },
            format: { durationSec: 1 },
            tags: ['factory'],
            favorite: false,
        });

        mocks.libraryState = {
            roots: [
                {
                    id: FACTORY_LIBRARY_ROOT_ID,
                    name: 'Factory Samples',
                    provider: 'browser',
                    rootRef: '',
                    connectedAt: 0,
                    status: 'ready',
                    fileCount: 2,
                    settings: { recursive: true },
                },
            ],
            samples: [factorySample('factory-kick', 'Kick'), factorySample('factory-snare', 'Snare')],
            folderTrees: {},
            activeRootId: FACTORY_LIBRARY_ROOT_ID,
            currentFolder: 'Drums',
            searchQuery: '',
            tagFilter: null,
            favoritesOnly: false,
            sortField: 'name',
            sortDirection: 'asc',
            scanning: false,
            scanProgress: 0,
        };

        render(<LibraryBrowser preview={mocks.preview} />);

        fireEvent.click(screen.getByRole('button', { name: 'Play Kick' }));
        await waitFor(() => {
            expect(mocks.ensureFactorySampleBuffer).toHaveBeenCalledWith({ sampleId: 'factory-kick' });
        });
        fireEvent.click(screen.getByRole('button', { name: 'Play Snare' }));
        await waitFor(() => {
            expect(mocks.preview.play).toHaveBeenCalledWith('factory-snare', snareBuffer);
        });

        await act(async () => {
            resolveKick({ status: 'resolved', buffer: kickBuffer });
        });

        expect(mocks.preview.play).toHaveBeenCalledExactlyOnceWith('factory-snare', snareBuffer);
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });
});
