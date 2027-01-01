import { act, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';

import { makeMusicalKey, toBpm } from '../../../models/LibraryTypes';
import { defaultLibraryState, libraryStore } from '../../../stores/libraryStore';
import { LibraryBrowser } from '../LibraryBrowser';
import { type LibraryPreview } from '../libraryPreviewTypes';
import { LibrarySourceBpmDraftsProvider } from '../LibrarySourceBpmDrafts';

vi.mock('#/modules/AudioEngine/useCases', () => ({
    readAudioEngine: () => ({
        subscribeCueAvailability: () => () => {},
        getCueAvailability: () => 'stereo',
    }),
    cacheAudioBuffer: vi.fn(),
    getAudioContext: vi.fn(),
    getCachedAudioBuffer: vi.fn(),
    holdAudioBufferForSession: vi.fn(),
    restoreUnpinnedAudioBuffersFromIdb: vi.fn(),
}));

const TICK_NAME = "Fits the song's tempo and key";

const preview: LibraryPreview = {
    playingId: null,
    gain: 0.7,
    setGain: () => {},
    begin: () => null,
    prepareSync: () => null,
    stop: () => {},
    auditioned: null,
    playheadSeconds: () => null,
};

/** The row's own figure: the player below the list writes the same tempo and key. */
function inkClassesOf(text: string): string[] {
    return within(screen.getByRole('listbox')).getByText(text).className.split(/\s+/);
}

function setMajorSongKey(keyRoot: number): void {
    projectStore.set({ ...structuredClone(defaultProjectStoreState), keyRoot, scaleName: 'major' });
}

describe('Library rows follow the song', () => {
    beforeEach(() => {
        projectStore.set(structuredClone(defaultProjectStoreState));
        transportStore.set({ ...defaultTransportState, tempo: 120 });
        tempoMapStore.set({ changes: [] });
        libraryStore.set({
            ...defaultLibraryState,
            roots: [
                {
                    id: 'root1',
                    name: 'Samples',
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
                    id: 'sample1',
                    libraryRootId: 'root1',
                    relativePath: 'Loop.wav',
                    displayName: 'Loop',
                    ext: 'wav',
                    folder: '',
                    sync: { exists: true, status: 'indexed' },
                    format: { durationSec: 1 },
                    analysis: { bpm: toBpm(132), key: makeMusicalKey('A', 'minor') },
                    tags: [],
                    favorite: false,
                },
            ],
            folderTrees: {},
            activeRootId: 'root1',
        });
    });

    afterEach(() => {
        libraryStore.set({ ...defaultLibraryState, roots: [], samples: [], folderTrees: {} });
        projectStore.set(structuredClone(defaultProjectStoreState));
        transportStore.set(structuredClone(defaultTransportState));
        tempoMapStore.set({ changes: [] });
    });

    it('moves the key mark when only the project key root changes', async () => {
        setMajorSongKey(0);
        render(<LibraryBrowser preview={preview} />, { wrapper: LibrarySourceBpmDraftsProvider });
        expect(inkClassesOf('Am')).toContain('text-foreground');

        act(() => setMajorSongKey(2));
        await waitFor(() => expect(inkClassesOf('Am')).toContain('text-text-tertiary'));

        act(() => setMajorSongKey(0));
        await waitFor(() => expect(inkClassesOf('Am')).toContain('text-foreground'));
    });

    it('re-marks a row when the song tempo, key or tempo map changes', async () => {
        render(<LibraryBrowser preview={preview} />, { wrapper: LibrarySourceBpmDraftsProvider });

        expect(inkClassesOf('132')).toContain('text-text-tertiary');
        expect(inkClassesOf('Am')).toContain('text-text-tertiary');
        expect(screen.queryByRole('img', { name: TICK_NAME })).toBeNull();

        act(() => transportStore.set({ ...defaultTransportState, tempo: 132 }));
        await waitFor(() => expect(inkClassesOf('132')).toContain('text-foreground'));
        expect(screen.queryByRole('img', { name: TICK_NAME })).toBeNull();

        act(() => projectStore.set({ ...structuredClone(defaultProjectStoreState), scaleName: 'major' }));
        expect(await screen.findByRole('img', { name: TICK_NAME })).toBeTruthy();
        expect(inkClassesOf('Am')).toContain('text-foreground');

        act(() => tempoMapStore.set({ changes: [{ id: 'c1', beat: 0, tempo: 90, curve: 'instant' }] }));
        await waitFor(() => expect(screen.queryByRole('img', { name: TICK_NAME })).toBeNull());
        expect(inkClassesOf('132')).toContain('text-text-tertiary');
        expect(inkClassesOf('Am')).toContain('text-foreground');
    });
});
