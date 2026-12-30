import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createFile,
    createFolderHandle,
    createSound,
    installPeaksPlatform,
    installVisibility,
} from '../../../__tests__/waveformPlatform';
import { type SampleRecord } from '../../../models/LibraryTypes';
import { defaultLibraryState, libraryStore } from '../../../stores/libraryStore';
import { waveformStore } from '../../../stores/waveformStore';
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
    getCachedAudioBuffer: () => null,
    restoreUnpinnedAudioBuffersFromIdb: vi.fn(),
}));

function createSample(id: string): SampleRecord {
    return {
        id,
        libraryRootId: 'root1',
        relativePath: `${id}.wav`,
        displayName: id,
        ext: 'wav',
        folder: '',
        sync: { exists: true, status: 'indexed', mtimeMs: 1 },
        format: { durationSec: 1 },
        tags: [],
        favorite: false,
    };
}

const preview: LibraryPreview = {
    playingId: 'Loop',
    gain: 0.7,
    setGain: vi.fn(),
    begin: () => null,
    prepareSync: () => null,
    stop: vi.fn(),
    auditioned: null,
    playheadSeconds: () => null,
};

function waveformOf(name: RegExp): Element | null {
    return screen.getByRole('option', { name }).querySelector('svg[preserveAspectRatio="none"]');
}

describe('Library row waveforms', () => {
    beforeEach(() => {
        installPeaksPlatform(() => Promise.resolve(createSound(0.5)));
        waveformStore.set({ bySampleId: new Map() });
        const files = new Map([
            ['Loop.wav', createFile(100, 1)],
            ['Shot.wav', createFile(200, 1)],
        ]);
        libraryStore.set({
            ...defaultLibraryState,
            roots: [
                {
                    id: 'root1',
                    name: 'Samples',
                    provider: 'browser',
                    rootRef: '',
                    handle: createFolderHandle(files),
                    connectedAt: 0,
                    status: 'ready',
                    fileCount: 2,
                    settings: { recursive: true },
                },
            ],
            samples: [createSample('Loop'), createSample('Shot')],
            activeRootId: 'root1',
        });
    });

    afterEach(() => {
        libraryStore.set({ ...defaultLibraryState, roots: [], samples: [], folderTrees: {} });
        vi.unstubAllGlobals();
    });

    it('draws each row once it is seen, the sounding one in the lit colour', async () => {
        const visibility = installVisibility();
        render(<LibraryBrowser preview={preview} />, { wrapper: LibrarySourceBpmDraftsProvider });
        expect(waveformOf(/^Sample Loop/)).toBeNull();

        visibility.show(true);

        await waitFor(() => expect(waveformOf(/^Sample Shot/)).toHaveClass('text-text-tertiary'));
        await waitFor(() => expect(waveformOf(/^Sample Loop/)).toHaveClass('text-lit'));
    });

    it('holds room under each name until its waveform is known, and none once there is certainly none', async () => {
        installPeaksPlatform(() => Promise.reject(new Error('unknown format')));
        const visibility = installVisibility();
        render(<LibraryBrowser preview={preview} />, { wrapper: LibrarySourceBpmDraftsProvider });
        const nameColumn = screen.getByText('Shot').parentElement;
        expect(nameColumn?.children).toHaveLength(2);

        visibility.show(true);

        await waitFor(() => expect(nameColumn?.children).toHaveLength(1));
    });
});
