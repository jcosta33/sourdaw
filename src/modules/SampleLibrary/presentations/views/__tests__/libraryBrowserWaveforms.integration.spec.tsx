import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createFile,
    createFolderHandle,
    createSound,
    type DecodedSound,
    installPeaksPlatform,
    installVisibility,
} from '../../../__tests__/waveformPlatform';
import { type SampleRecord } from '../../../models/LibraryTypes';
import { defaultLibraryState, libraryStore, updateLibraryRootStatus } from '../../../stores/libraryStore';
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
    holdAudioBufferForSession: vi.fn(),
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

function statusOf(sampleId: string): string | undefined {
    return waveformStore.value?.bySampleId.get(sampleId)?.status;
}

describe('Library row waveforms', () => {
    let files: Map<string, File>;

    beforeEach(() => {
        installPeaksPlatform(() => Promise.resolve(createSound(0.5)));
        waveformStore.set({ bySampleId: new Map() });
        files = new Map([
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

    it('gives up the turn of a row that leaves view or unmounts, and asks again once it is seen', async () => {
        const decodings: PromiseWithResolvers<DecodedSound>[] = [];
        installPeaksPlatform(() => {
            const decoding = Promise.withResolvers<DecodedSound>();
            decodings.push(decoding);
            return decoding.promise;
        });
        const visibility = installVisibility();
        files.set('Tom.wav', createFile(300, 1));
        libraryStore.set({
            ...defaultLibraryState,
            roots: libraryStore.value?.roots ?? [],
            samples: [createSample('Loop'), createSample('Shot'), createSample('Tom')],
            activeRootId: 'root1',
        });
        const view = render(<LibraryBrowser preview={preview} />, { wrapper: LibrarySourceBpmDraftsProvider });

        visibility.show(true);
        expect(statusOf('Tom')).toBe('queued');

        visibility.show(false);
        expect(statusOf('Tom')).toBeUndefined();
        expect(statusOf('Loop')).toBe('reading');

        visibility.show(true);
        await waitFor(() => expect(statusOf('Tom')).toBe('queued'));
        view.unmount();
        expect(statusOf('Tom')).toBeUndefined();

        await waitFor(() => expect(decodings).toHaveLength(2));
        for (const decoding of decodings) {
            decoding.resolve(createSound(0.5));
        }
        await waitFor(() => expect([statusOf('Loop'), statusOf('Shot')]).toEqual(['drawn', 'drawn']));
    });

    it('keeps the room of rows not yet drawn, and asks for nothing, while their root is rescanned', async () => {
        updateLibraryRootStatus('root1', 'scanning');
        const visibility = installVisibility();
        render(<LibraryBrowser preview={preview} />, { wrapper: LibrarySourceBpmDraftsProvider });
        const nameColumn = screen.getByText('Shot').parentElement;

        visibility.show(true);
        expect(nameColumn?.children).toHaveLength(2);
        expect(waveformStore.value?.bySampleId.size).toBe(0);

        act(() => {
            updateLibraryRootStatus('root1', 'ready');
        });
        await waitFor(() => expect(waveformOf(/^Sample Shot/)).not.toBeNull());
        await waitFor(() => expect(statusOf('Loop')).toBe('drawn'));
    });
});
