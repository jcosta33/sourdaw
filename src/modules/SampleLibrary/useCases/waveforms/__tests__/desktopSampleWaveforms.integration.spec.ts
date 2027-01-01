import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { desktopInvoke, readFileBytes } from '#/utils/desktopBridge';

import { createSound, type DecodedSound, installPeaksPlatform } from '../../../__tests__/waveformPlatform';
import { type SampleRecord } from '../../../models/LibraryTypes';
import { ROW_PEAK_COUNT } from '../../../models/SamplePeaks';
import { defaultLibraryState, libraryStore } from '../../../stores/libraryStore';
import { waveformStore } from '../../../stores/waveformStore';
import { requestSampleWaveform } from '../requestSampleWaveform';

vi.mock('#/utils/desktopBridge', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/utils/desktopBridge')>()),
    desktopInvoke: vi.fn(),
    readFileBytes: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    getAudioContext: vi.fn(),
    getCachedAudioBuffer: vi.fn(),
}));

const ROOT_PATH = '/Users/jose/Samples';
const MEBIBYTE = 1024 * 1024;

const decode = vi.fn<(bytes: ArrayBuffer) => Promise<DecodedSound>>();

function createSample(relativePath: string): SampleRecord {
    return {
        id: relativePath,
        libraryRootId: 'desktop-root',
        relativePath,
        displayName: relativePath,
        ext: 'wav',
        folder: '',
        sync: { exists: true, status: 'indexed' },
        format: {},
        tags: [],
        favorite: false,
    };
}

function listed(name: string, sizeBytes?: number): Record<string, unknown> {
    return { name, is_directory: false, size_bytes: sizeBytes };
}

/** What `list_directory` answers for each folder; a wav may take 32 MiB and no more. */
const listings = new Map([
    [ROOT_PATH, [listed('loop.wav', 2048)]],
    [
        `${ROOT_PATH}/Drums`,
        [listed('long.wav', 32 * MEBIBYTE + 1), listed('kick.wav', 16 * MEBIBYTE), listed('unsized.wav')],
    ],
]);

beforeEach(() => {
    vi.clearAllMocks();
    installPeaksPlatform(decode);
    vi.stubGlobal('sourdaw', {});
    decode.mockResolvedValue(createSound(0.5));
    vi.mocked(desktopInvoke).mockImplementation((_command, args) =>
        Promise.resolve(listings.get(String(args?.path)) ?? [])
    );
    vi.mocked(readFileBytes).mockResolvedValue(new Uint8Array(16));
    libraryStore.set({
        ...defaultLibraryState,
        roots: [
            {
                id: 'desktop-root',
                name: 'Samples',
                provider: 'desktop',
                rootRef: ROOT_PATH,
                connectedAt: 1,
                status: 'ready',
                fileCount: 4,
                settings: { recursive: true },
            },
        ],
    });
    waveformStore.set({ bySampleId: new Map() });
});

afterEach(() => {
    libraryStore.set(defaultLibraryState);
    vi.unstubAllGlobals();
});

describe('requestSampleWaveform in a desktop folder', () => {
    it.each([
        { reason: 'is over the size limit', relativePath: 'Drums/long.wav' },
        { reason: 'is listed without a size', relativePath: 'Drums/unsized.wav' },
        { reason: 'is missing from its folder', relativePath: 'Drums/gone.wav' },
    ])('reads none of a file that $reason', async ({ relativePath }) => {
        await requestSampleWaveform(createSample(relativePath));

        expect(readFileBytes).not.toHaveBeenCalled();
        expect(waveformStore.value?.bySampleId.get(relativePath)?.status).toBe('none');
    });

    it.each([
        { relativePath: 'loop.wav', folderPath: ROOT_PATH },
        { relativePath: 'Drums/kick.wav', folderPath: `${ROOT_PATH}/Drums` },
    ])('reads $relativePath once its folder lists it within the limit', async ({ relativePath, folderPath }) => {
        await requestSampleWaveform(createSample(relativePath));

        expect(desktopInvoke).toHaveBeenCalledWith('list_directory', { path: folderPath });
        expect(readFileBytes).toHaveBeenCalledWith({ path: `${ROOT_PATH}/${relativePath}` });
        expect(waveformStore.value?.bySampleId.get(relativePath)).toMatchObject({
            status: 'drawn',
            peaks: Array.from({ length: ROW_PEAK_COUNT }, () => 0.5),
        });
    });
});
