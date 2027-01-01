import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FACTORY_LIBRARY_ROOT_ID } from '#/modules/FactorySynthesis/useCases';

import {
    createFile,
    createFolderHandle,
    createSound,
    type DecodedSound,
    installPeaksPlatform,
    readHandedOverBuffers,
} from '../../../__tests__/waveformPlatform';
import { type LibraryRoot, type SampleRecord } from '../../../models/LibraryTypes';
import { ROW_PEAK_COUNT } from '../../../models/SamplePeaks';
import { readStoredPeaks } from '../../../repositories/libraryPeaks/readStoredPeaks';
import { defaultLibraryState, libraryStore } from '../../../stores/libraryStore';
import { type SampleWaveform, waveformStore } from '../../../stores/waveformStore';
import { forgetFactoryWaveforms } from '../forgetFactoryWaveforms';
import { forgetLibraryRootWaveforms } from '../forgetLibraryRootWaveforms';
import { requestSampleWaveform } from '../requestSampleWaveform';
import { scanAndRetakeWaveforms } from '../scanAndRetakeWaveforms';
import { withdrawSampleWaveformRequest } from '../withdrawSampleWaveformRequest';

const engine = vi.hoisted(() => ({
    getCachedAudioBuffer: vi.fn<(input: { bufferId: string }) => unknown>(),
    renderFactorySamples: vi.fn<() => Promise<unknown[]>>(),
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    getAudioContext: vi.fn(),
    getCachedAudioBuffer: engine.getCachedAudioBuffer,
}));

vi.mock('#/modules/FactorySynthesis/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/FactorySynthesis/useCases')>()),
    renderFactorySamples: engine.renderFactorySamples,
}));

const decode = vi.fn<(bytes: ArrayBuffer) => Promise<DecodedSound>>();
const files = new Map<string, File>();
let folder: FileSystemDirectoryHandle;

function createRoot(id: string, status: LibraryRoot['status'] = 'ready'): LibraryRoot {
    return {
        id,
        name: id,
        provider: 'browser',
        rootRef: id,
        handle: folder,
        connectedAt: 1,
        status,
        fileCount: 1,
        settings: { recursive: true },
    };
}

function createSample(id: string, libraryRootId = 'root-a', mtimeMs = 1): SampleRecord {
    return {
        id,
        libraryRootId,
        relativePath: `${id}.wav`,
        displayName: id,
        ext: 'wav',
        folder: '',
        sync: { exists: true, status: 'indexed', mtimeMs },
        format: {},
        tags: [],
        favorite: false,
    };
}

function connect(roots: LibraryRoot[]): void {
    libraryStore.set({ ...defaultLibraryState, roots });
}

function statusOf(sampleId: string): SampleWaveform['status'] | undefined {
    return waveformStore.value?.bySampleId.get(sampleId)?.status;
}

function peaksOf(sampleId: string): readonly number[] | undefined {
    const waveform = waveformStore.value?.bySampleId.get(sampleId);
    if (waveform?.status !== 'drawn') {
        return undefined;
    }
    return waveform.peaks;
}

/** What a new session starts with: the database stays, memory does not. */
function reload(): void {
    waveformStore.set({ bySampleId: new Map() });
}

beforeEach(() => {
    vi.clearAllMocks();
    installPeaksPlatform(decode);
    forgetFactoryWaveforms();
    decode.mockImplementation(() => Promise.resolve(createSound(0.5)));
    engine.getCachedAudioBuffer.mockReturnValue(null);
    files.clear();
    for (const [index, id] of ['one', 'two', 'three'].entries()) {
        files.set(`${id}.wav`, createFile(100 + index, 1));
    }
    folder = createFolderHandle(files);
    connect([createRoot('root-a'), createRoot('root-b')]);
    reload();
});

afterEach(() => {
    libraryStore.set(defaultLibraryState);
    vi.unstubAllGlobals();
});

describe('requestSampleWaveform', () => {
    it('takes the peaks of a sample once a session and draws them', async () => {
        await requestSampleWaveform(createSample('one'));
        await requestSampleWaveform(createSample('one'));

        expect(decode).toHaveBeenCalledTimes(1);
        expect(peaksOf('one')).toEqual(Array.from({ length: ROW_PEAK_COUNT }, () => 0.5));
    });

    it('draws stored peaks after a reload without opening the file, until the record says it changed', async () => {
        await requestSampleWaveform(createSample('one'));
        reload();
        const opened = vi.spyOn(folder, 'getFileHandle');

        await requestSampleWaveform(createSample('one'));
        expect(opened).not.toHaveBeenCalled();
        expect(decode).toHaveBeenCalledTimes(1);
        expect(peaksOf('one')).toHaveLength(ROW_PEAK_COUNT);

        reload();
        await requestSampleWaveform(createSample('one', 'root-a', 2));
        expect(opened).toHaveBeenCalledTimes(1);
        expect(decode).toHaveBeenCalledTimes(2);
    });

    it('decodes no file over the size limit for its format', async () => {
        files.set('one.wav', createFile(32 * 1024 * 1024 + 1, 1));

        await requestSampleWaveform(createSample('one'));

        expect(decode).not.toHaveBeenCalled();
        expect(statusOf('one')).toBe('none');
    });

    it('hands decoded channels to the worker as they are and keeps a resident buffer whole', async () => {
        const decoded = createSound(0.5);
        decode.mockResolvedValue(decoded);
        await requestSampleWaveform(createSample('one'));
        expect(readHandedOverBuffers()).toEqual([decoded.getChannelData(0).buffer]);
        expect(readHandedOverBuffers()[0]).toBe(decoded.getChannelData(0).buffer);

        const resident = createSound(0.75);
        engine.getCachedAudioBuffer.mockReturnValue(resident);
        connect([createRoot(FACTORY_LIBRARY_ROOT_ID)]);
        await requestSampleWaveform(createSample('resident', FACTORY_LIBRARY_ROOT_ID));

        expect(readHandedOverBuffers()).toHaveLength(2);
        expect(readHandedOverBuffers()[1]).not.toBe(resident.getChannelData(0).buffer);
    });

    it('draws a sample when the peaks database can be neither read nor written', async () => {
        vi.stubGlobal('indexedDB', undefined);

        await requestSampleWaveform(createSample('one'));

        expect(peaksOf('one')).toEqual(Array.from({ length: ROW_PEAK_COUNT }, () => 0.5));
    });

    it('takes the peaks again in the same session when a rescan finds a newer file', async () => {
        await requestSampleWaveform(createSample('one'));
        files.set('one.wav', createFile(100, 2));
        decode.mockImplementation(() => Promise.resolve(createSound(0.25)));

        await requestSampleWaveform(createSample('one', 'root-a', 2));

        expect(peaksOf('one')).toEqual(Array.from({ length: ROW_PEAK_COUNT }, () => 0.25));
    });

    it('decodes two samples at a time', async () => {
        const pending: PromiseWithResolvers<DecodedSound>[] = [];
        decode.mockImplementation(() => {
            const decoding = Promise.withResolvers<DecodedSound>();
            pending.push(decoding);
            return decoding.promise;
        });
        const opened = vi.spyOn(folder, 'getFileHandle');
        const requests = ['one', 'two', 'three'].map((id) => requestSampleWaveform(createSample(id)));

        await vi.waitFor(() => expect(decode).toHaveBeenCalledTimes(2));
        expect(opened).toHaveBeenCalledTimes(2);
        pending[0]?.resolve(createSound(0.5));
        await vi.waitFor(() => expect(decode).toHaveBeenCalledTimes(3));
        pending[1]?.resolve(createSound(0.5));
        pending[2]?.resolve(createSound(0.5));
        await Promise.all(requests);

        expect(peaksOf('three')).toHaveLength(ROW_PEAK_COUNT);
    });

    it('takes back a request still waiting its turn, and leaves one already being read', async () => {
        const pending: PromiseWithResolvers<DecodedSound>[] = [];
        decode.mockImplementation(() => {
            const decoding = Promise.withResolvers<DecodedSound>();
            pending.push(decoding);
            return decoding.promise;
        });
        const requests = ['one', 'two', 'three'].map((id) => requestSampleWaveform(createSample(id)));
        await vi.waitFor(() => expect(decode).toHaveBeenCalledTimes(2));
        expect(statusOf('three')).toBe('queued');

        withdrawSampleWaveformRequest('three');
        withdrawSampleWaveformRequest('one');
        expect(statusOf('three')).toBeUndefined();
        expect(statusOf('one')).toBe('reading');

        for (const decoding of pending) {
            decoding.resolve(createSound(0.5));
        }
        await Promise.all(requests);
        expect(decode).toHaveBeenCalledTimes(2);
    });

    it('leaves a sample that cannot be decoded without a waveform and does not try it again', async () => {
        decode.mockRejectedValue(new Error('unknown format'));

        await requestSampleWaveform(createSample('one'));
        await requestSampleWaveform(createSample('one'));

        expect(decode).toHaveBeenCalledTimes(1);
        expect(statusOf('one')).toBe('none');
    });

    it('does not open a file of a root without access, and takes it once access is back', async () => {
        const opened = vi.spyOn(folder, 'getFileHandle');
        connect([createRoot('root-a', 'permission_required')]);
        await requestSampleWaveform(createSample('one'));

        expect(opened).not.toHaveBeenCalled();
        expect(peaksOf('one')).toBeUndefined();

        connect([createRoot('root-a')]);
        await requestSampleWaveform(createSample('one'));
        expect(peaksOf('one')).toHaveLength(ROW_PEAK_COUNT);
    });

    it('draws a factory sample from its resident buffer without a render', async () => {
        connect([createRoot(FACTORY_LIBRARY_ROOT_ID)]);
        engine.getCachedAudioBuffer.mockReturnValue(createSound(0.75));

        await requestSampleWaveform(createSample('resident', FACTORY_LIBRARY_ROOT_ID));

        expect(peaksOf('resident')).toEqual(Array.from({ length: ROW_PEAK_COUNT }, () => 0.75));
        expect(engine.renderFactorySamples).not.toHaveBeenCalled();
    });

    it('draws every other factory sample from one render of the pack, and stores none', async () => {
        const kick = createSample('kick', FACTORY_LIBRARY_ROOT_ID);
        const snare = createSample('snare', FACTORY_LIBRARY_ROOT_ID);
        libraryStore.set({
            ...defaultLibraryState,
            roots: [createRoot(FACTORY_LIBRARY_ROOT_ID)],
            samples: [kick, snare],
        });
        engine.renderFactorySamples.mockResolvedValue([
            { id: 'kick', buffer: createSound(1) },
            { id: 'snare', buffer: createSound(0.25) },
        ]);

        await requestSampleWaveform(kick);
        expect(peaksOf('snare')).toEqual(Array.from({ length: ROW_PEAK_COUNT }, () => 0.25));

        await requestSampleWaveform(snare);
        expect(engine.renderFactorySamples).toHaveBeenCalledTimes(1);
        expect(peaksOf('kick')).toEqual(Array.from({ length: ROW_PEAK_COUNT }, () => 1));
        await expect(readStoredPeaks('kick')).resolves.toBeUndefined();
        expect(decode).not.toHaveBeenCalled();
    });

    it('does not render again after a failed render, until the factory pack is rescanned', async () => {
        connect([createRoot(FACTORY_LIBRARY_ROOT_ID)]);
        engine.renderFactorySamples.mockRejectedValueOnce(new Error('render timed out'));
        engine.renderFactorySamples.mockResolvedValue([{ id: 'snare', buffer: createSound(0.25) }]);

        await requestSampleWaveform(createSample('kick', FACTORY_LIBRARY_ROOT_ID));
        await requestSampleWaveform(createSample('snare', FACTORY_LIBRARY_ROOT_ID));
        expect(engine.renderFactorySamples).toHaveBeenCalledTimes(1);
        expect(statusOf('snare')).toBe('none');

        forgetFactoryWaveforms();
        expect(statusOf('snare')).toBeUndefined();
        await requestSampleWaveform(createSample('snare', FACTORY_LIBRARY_ROOT_ID));
        expect(engine.renderFactorySamples).toHaveBeenCalledTimes(2);
        expect(peaksOf('snare')).toHaveLength(ROW_PEAK_COUNT);
    });
});

describe('scanAndRetakeWaveforms', () => {
    const scan = (): Promise<void> => Promise.resolve();

    function seedSamples(samples: SampleRecord[]): void {
        libraryStore.set({ ...defaultLibraryState, roots: [createRoot('root-a')], samples });
    }

    const unprovenSample = (): SampleRecord => ({
        ...createSample('one'),
        sync: { exists: true, status: 'indexed' },
    });

    it('lets no unproven request still being read store peaks during the scan', async () => {
        const sample = unprovenSample();
        seedSamples([sample]);
        const decoding = Promise.withResolvers<DecodedSound>();
        decode.mockReturnValue(decoding.promise);
        const request = requestSampleWaveform(sample);
        await vi.waitFor(() => expect(decode).toHaveBeenCalled());

        await scanAndRetakeWaveforms('root-a', async () => {
            decoding.resolve(createSound(0.5));
            await request;
        });

        await expect(readStoredPeaks('one')).resolves.toBeUndefined();
    });

    it('retries a request that is still unanswered when the scan ends', async () => {
        const sample = createSample('one');
        seedSamples([sample]);
        const decoding = Promise.withResolvers<DecodedSound>();
        decode.mockReturnValue(decoding.promise);
        const request = requestSampleWaveform(sample);
        await vi.waitFor(() => expect(decode).toHaveBeenCalled());

        await scanAndRetakeWaveforms('root-a', scan);
        expect(statusOf('one')).toBeUndefined();

        decoding.resolve(createSound(0.5));
        await request;
        expect(statusOf('one')).toBeUndefined();
    });

    it('retakes a sample whose record cannot prove its file is unchanged', async () => {
        const sample = unprovenSample();
        seedSamples([sample]);
        await requestSampleWaveform(sample);
        decode.mockImplementation(() => Promise.resolve(createSound(0.25)));

        await scanAndRetakeWaveforms('root-a', scan);
        expect(statusOf('one')).toBeUndefined();
        await expect(readStoredPeaks('one')).resolves.toBeUndefined();

        await requestSampleWaveform(sample);
        expect(peaksOf('one')).toEqual(Array.from({ length: ROW_PEAK_COUNT }, () => 0.25));
    });

    it('keeps the waveform of a record that proves itself and retries one that failed', async () => {
        const kept = createSample('one');
        const failed = createSample('two');
        seedSamples([kept, failed]);
        await requestSampleWaveform(kept);
        decode.mockRejectedValueOnce(new Error('file busy'));
        await requestSampleWaveform(failed);
        expect(statusOf('two')).toBe('none');

        await scanAndRetakeWaveforms('root-a', scan);

        expect(peaksOf('one')).toHaveLength(ROW_PEAK_COUNT);
        await expect(readStoredPeaks('one')).resolves.toBeDefined();
        await requestSampleWaveform(failed);
        expect(peaksOf('two')).toHaveLength(ROW_PEAK_COUNT);
    });
});

describe('forgetLibraryRootWaveforms', () => {
    it("forgets the root's peaks in memory and in storage and keeps those of other roots", async () => {
        await requestSampleWaveform(createSample('one'));
        await requestSampleWaveform(createSample('two', 'root-b'));

        await forgetLibraryRootWaveforms('root-a');

        expect(peaksOf('one')).toBeUndefined();
        await expect(readStoredPeaks('one')).resolves.toBeUndefined();
        expect(peaksOf('two')).toHaveLength(ROW_PEAK_COUNT);
        await expect(readStoredPeaks('two')).resolves.toMatchObject({ libraryRootId: 'root-b' });
    });

    it('keeps a sample that was still decoding from being drawn or stored afterwards', async () => {
        const decoding = Promise.withResolvers<DecodedSound>();
        decode.mockReturnValue(decoding.promise);
        const request = requestSampleWaveform(createSample('one'));
        await vi.waitFor(() => expect(decode).toHaveBeenCalled());

        await forgetLibraryRootWaveforms('root-a');
        decoding.resolve(createSound(0.5));
        await request;

        expect(peaksOf('one')).toBeUndefined();
        await expect(readStoredPeaks('one')).resolves.toBeUndefined();
    });
});
