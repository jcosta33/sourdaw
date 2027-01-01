import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { hashBytesSha256 } from '#/infra/archive/contentHash';
import { createCrc32 } from '#/infra/archive/crc32';
import { createStreamingStoreZipWriter } from '#/infra/archive/createStreamingStoreZipWriter';
import { branchStore } from '#/modules/CrdtDocument/stores';
import { bytesToBase64 } from '#/utils/base64';

import { branchListFixture } from '../../../../__tests__/branchListFixture';
import { concatBundleChunks, readPortableBundleBlob } from '../../../../__tests__/portableBundleTestHelper';
import { CURRENT_PROJECT_VERSION } from '../../../../models/ProjectData';
import { projectOriginalMediaPort } from '../../../../ports/projectOriginalMediaPort';
import { projectLoadFailureStore } from '../../../../stores/projectLoadFailureStore';
import { buildPortableSourdawFile } from '../../helpers/__tests__/buildPortableSourdawFile';
import { pendingProjectReplacements } from '../../pendingProjectReplacements';
import { pickAndImportProjectFile } from '../pickAndImportProjectFile';

import type { PortableProjectManifest } from '../../../../models/PortableProjectBundle';
import type { HydratableProjectData, HydratableProjectTrack } from '../../helpers/isHydratableProjectData';
import type { ProjectLoadTransaction } from '../../helpers/runProjectLoadTransaction';

const transactionSentinel: ProjectLoadTransaction = {
    prepare: vi.fn(),
    activate: vi.fn(),
    abandon: vi.fn(),
    canActivate: vi.fn(),
    isCurrent: vi.fn(),
    signal: new AbortController().signal,
};

const mocks = vi.hoisted(() => {
    const projectStoreValue: {
        value: { name: string; createdAt: number; dirty: boolean; initialized: boolean; loading: boolean } | null;
    } = {
        value: null,
    };
    return {
        pickFiles: vi.fn<() => Promise<File[] | null>>(),
        runProjectLoadTransaction: vi.fn<() => ProjectLoadTransaction>(),
        applyImportedProjectData:
            vi.fn<
                (input: {
                    data?: unknown;
                    decodedAudioBuffers?: Record<string, AudioBuffer>;
                    decodedDurabilitySources?: unknown;
                    decodedFreezeProjectIds?: Record<string, number>;
                    outgoingProject?: string;
                    shouldProceed?: () => boolean;
                    transaction?: unknown;
                }) => Promise<boolean>
            >(),
        notifyUser: vi.fn<(message: string, level?: 'info' | 'success' | 'warning' | 'error') => void>(),
        loggerError: vi.fn<(error: Error) => void>(),
        loggerWarn: vi.fn<(message: string, context?: unknown) => void>(),
        saveProject: vi.fn<() => Promise<boolean>>(),
        confirmUser: vi.fn<() => Promise<boolean>>(),
        projectStoreValue,
    };
});

const originalMedia = vi.hoisted(() => ({
    restore: vi.fn(),
    activate: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getAudioContext: () => ({
        createBuffer: (numberOfChannels: number, length: number, sampleRate: number) => {
            const channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
            return {
                sampleRate,
                numberOfChannels,
                length,
                duration: length / sampleRate,
                getChannelData: (ch: number) => channels[ch]!,
                copyToChannel: (src: Float32Array<ArrayBuffer>, ch: number, offset = 0) => {
                    channels[ch]!.set(src, offset);
                },
                copyFromChannel: (dst: Float32Array<ArrayBuffer>, ch: number, offset = 0) => {
                    dst.set(channels[ch]!.subarray(offset, offset + dst.length));
                },
            } as AudioBuffer;
        },
    }),
}));

vi.mock('#/modules/Collaboration/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Collaboration/useCases')>()),
    restoreProjectOriginalMedia: originalMedia.restore,
    activateProjectOriginalMedia: originalMedia.activate,
}));

vi.mock('../../../fileDialog', () => ({
    pickFiles: mocks.pickFiles,
}));

vi.mock('../../helpers/runProjectLoadTransaction', () => ({
    runProjectLoadTransaction: mocks.runProjectLoadTransaction,
}));

vi.mock('../applyImportedProjectData', () => ({
    applyImportedProjectData: mocks.applyImportedProjectData,
}));

vi.mock('../../saveProject/saveProject', () => ({
    saveProject: mocks.saveProject,
}));

vi.mock('../../../../stores/projectStore', () => ({
    projectStore: {
        get value() {
            return mocks.projectStoreValue.value;
        },
    },
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: mocks.notifyUser,
}));

vi.mock('#/utils/Notification/confirmUser', () => ({
    confirmUser: mocks.confirmUser,
}));

vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>()),
    captureProjectIdentity: () => 'open-project-identity',
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: {
        error: mocks.loggerError,
        warn: mocks.loggerWarn,
    },
}));

const PROJECT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function makeProjectData(name = 'My Song', extras?: Partial<HydratableProjectData>): HydratableProjectData {
    return {
        version: 2,
        meta: {
            projectId: PROJECT_ID,
            name,
            createdAt: 1,
            updatedAt: 1,
            keyRoot: 0,
            scaleName: 'Major',
            tuning: { name: '12-TET', frequencies: [] },
        },
        arrangement: { tracks: [] },
        ...extras,
    };
}

function makeAudioTrackWithAssetHash(assetHash: string): HydratableProjectTrack {
    return {
        id: 'track',
        name: 'Audio',
        kind: 'audio',
        clips: [
            {
                id: 'clip',
                trackId: 'track',
                name: 'Take',
                startBeat: 0,
                endBeat: 4,
                type: 'audio',
                bufferId: 'pcm',
                assetHash,
                fadeInBeats: 0,
                fadeOutBeats: 0,
                gain: 1,
                color: '#fff',
                locked: false,
                muted: false,
            },
        ],
    };
}

function makeLegacyOriginalMediaFixture() {
    const bytes = new Uint8Array([10, 20, 30, 40, 50]);
    const hash = hashBytesSha256(bytes);
    const projectData = makeProjectData('Legacy Original', {
        arrangement: { tracks: [makeAudioTrackWithAssetHash(hash)] },
    });
    const originalMediaArchive = {
        format: 'sourdaw-original-media-v1',
        assets: [{ hash, bytes: bytesToBase64(bytes) }],
        unavailable: [] as string[],
    };
    return { bytes, hash, projectData, originalMediaArchive };
}

function openSong(dirty: boolean) {
    return { name: 'Open Song', createdAt: 1, dirty, initialized: true, loading: false };
}

async function rewriteManifest(
    file: File,
    transform: (manifest: PortableProjectManifest) => Record<string, unknown>
): Promise<File> {
    const bundle = await readPortableBundleBlob(file);
    const manifest = transform(bundle.manifest);
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    const writer = createStreamingStoreZipWriter({
        sink: (chunk) => {
            chunks.push(chunk);
        },
    });
    for (const path of bundle.entryOrder) {
        if (path === 'manifest.json') {
            continue;
        }
        const entryBytes = await bundle.zip.readEntryBytes(path);
        const crc = createCrc32();
        crc.update(entryBytes);
        await writer.beginEntry({ path, byteLength: entryBytes.byteLength, crc32: crc.digest() });
        await writer.write(entryBytes);
        await writer.endEntry();
    }
    const nextManifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
    const nextCrc = createCrc32();
    nextCrc.update(nextManifestBytes);
    await writer.beginEntry({
        path: 'manifest.json',
        byteLength: nextManifestBytes.byteLength,
        crc32: nextCrc.digest(),
    });
    await writer.write(nextManifestBytes);
    await writer.endEntry();
    await writer.finish();
    return new File([concatBundleChunks(chunks)], file.name, { type: 'application/octet-stream' });
}

describe('pickAndImportProjectFile', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        originalMedia.restore.mockReset();
        originalMedia.activate.mockReset();
        projectOriginalMediaPort.configure({
            capture: async () => ({ media: new Map(), unavailable: [] }),
            restore: originalMedia.restore,
            activate: originalMedia.activate,
        });
        originalMedia.restore.mockResolvedValue(undefined);
        originalMedia.activate.mockResolvedValue(undefined);
        mocks.runProjectLoadTransaction.mockReturnValue(transactionSentinel);
        mocks.saveProject.mockResolvedValue(true);
        mocks.confirmUser.mockResolvedValue(false);
        mocks.projectStoreValue.value = null;
        projectLoadFailureStore.set(null);
        branchStore.set(branchListFixture());
    });

    it('returns false without starting a transaction when no file is selected', async () => {
        mocks.pickFiles.mockResolvedValue(null);

        await expect(pickAndImportProjectFile()).resolves.toBe(false);

        expect(mocks.pickFiles).toHaveBeenCalledExactlyOnceWith({
            multiple: false,
            filters: [{ name: 'Sourdaw Project', extensions: ['sourdaw'] }],
        });
        expect(mocks.runProjectLoadTransaction).not.toHaveBeenCalled();
        expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
    });

    it('asks about the other branches after a failed load and keeps them on Cancel', async () => {
        mocks.projectStoreValue.value = openSong(false);
        projectLoadFailureStore.set({ message: 'The project failed to open.', projectName: 'Open Song' });
        branchStore.set(branchListFixture('Idea'));
        mocks.pickFiles.mockResolvedValue([
            new File([JSON.stringify({ version: 1, meta: { name: 'My Song' } })], 'song.sourdaw'),
        ]);

        await expect(pickAndImportProjectFile()).resolves.toBe(false);

        expect(mocks.confirmUser).toHaveBeenCalledOnce();
        expect(mocks.saveProject).not.toHaveBeenCalled();
        expect(mocks.runProjectLoadTransaction).not.toHaveBeenCalled();
        expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('returns false when the picker resolves an empty selection', async () => {
        mocks.pickFiles.mockResolvedValue([]);

        await expect(pickAndImportProjectFile()).resolves.toBe(false);

        expect(mocks.runProjectLoadTransaction).not.toHaveBeenCalled();
        expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
    });

    it('reads a portable .sourdaw bundle and delegates decoded data to applyImportedProjectData', async () => {
        const projectData = makeProjectData('My Song');
        const file = await buildPortableSourdawFile(projectData);
        mocks.pickFiles.mockResolvedValue([file]);
        mocks.applyImportedProjectData.mockResolvedValue(true);

        await expect(pickAndImportProjectFile()).resolves.toBe(true);

        expect(mocks.runProjectLoadTransaction).toHaveBeenCalledTimes(1);
        expect(mocks.applyImportedProjectData).toHaveBeenCalledWith({
            data: projectData,
            decodedAudioBuffers: {},
            decodedDurabilitySources: {},
            decodedFreezeProjectIds: {},
            outgoingProject: 'save-closed-takes',
            shouldProceed: expect.any(Function),
            transaction: transactionSentinel,
        });
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('refuses malformed mixer snapshots before installing a portable project', async () => {
        const openProject = openSong(false);
        mocks.projectStoreValue.value = openProject;
        const incoming = makeProjectData('Unreadable mixer snapshots', {
            mixerSnapshots: {
                snapshots: [
                    {
                        id: 'verse',
                        name: 'Verse',
                        createdAt: 1,
                        channels: [{ trackId: 'track-1', gain: 0.5, pan: 0, muted: false }],
                    },
                ],
            },
        });
        mocks.pickFiles.mockResolvedValue([await buildPortableSourdawFile(incoming)]);
        mocks.applyImportedProjectData.mockResolvedValue(true);

        await expect(pickAndImportProjectFile()).resolves.toBe(false);

        expect(mocks.runProjectLoadTransaction).toHaveBeenCalledOnce();
        expect(transactionSentinel.abandon).toHaveBeenCalledOnce();
        expect(transactionSentinel.activate).not.toHaveBeenCalled();
        expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
        expect(mocks.projectStoreValue.value).toBe(openProject);
        expect(projectLoadFailureStore.value).toBeNull();
        expect(mocks.notifyUser).toHaveBeenCalledWith('Failed to read project file', 'error');
        expect(mocks.loggerError).toHaveBeenCalledWith(
            expect.objectContaining({
                cause: expect.objectContaining({
                    message: 'Portable project snapshot identity does not match its manifest',
                }),
            })
        );
    });

    it('restores embedded original media before publishing the imported project', async () => {
        const bytes = new Uint8Array([1, 2, 3, 4]);
        const hash = hashBytesSha256(bytes);
        const data = makeProjectData('Imported original', {
            arrangement: {
                tracks: [
                    {
                        id: 'track',
                        name: 'Audio',
                        kind: 'audio',
                        clips: [
                            {
                                id: 'clip',
                                trackId: 'track',
                                name: 'Take',
                                startBeat: 0,
                                endBeat: 4,
                                type: 'audio',
                                bufferId: 'pcm',
                                assetHash: hash,
                                fadeInBeats: 0,
                                fadeOutBeats: 0,
                                gain: 1,
                                color: '#fff',
                                locked: false,
                                muted: false,
                            },
                        ],
                    },
                ],
            },
        });
        const file = await buildPortableSourdawFile(data, {
            originalMedia: new Map([[hash, new Blob([bytes])]]),
        });
        mocks.pickFiles.mockResolvedValue([file]);
        mocks.applyImportedProjectData.mockResolvedValue(true);

        await expect(pickAndImportProjectFile()).resolves.toBe(true);

        expect(originalMedia.restore).toHaveBeenCalledExactlyOnceWith(
            PROJECT_ID,
            new Map([[hash, bytes]]),
            expect.any(Function)
        );
        expect(mocks.applyImportedProjectData).toHaveBeenCalledOnce();
        expect(originalMedia.activate).toHaveBeenCalledExactlyOnceWith(PROJECT_ID, [hash], expect.any(Function));
    });

    it('imports legacy flat-JSON files through applyImportedProjectData without original media restore', async () => {
        const projectData = makeProjectData('Legacy');
        mocks.pickFiles.mockResolvedValue([new File([JSON.stringify(projectData)], 'legacy.sourdaw')]);
        mocks.applyImportedProjectData.mockResolvedValue(true);

        await expect(pickAndImportProjectFile()).resolves.toBe(true);

        expect(mocks.applyImportedProjectData).toHaveBeenCalledOnce();
        expect(mocks.applyImportedProjectData).toHaveBeenCalledWith(
            expect.objectContaining({
                data: projectData,
                outgoingProject: 'save-closed-takes',
                shouldProceed: expect.any(Function),
                transaction: transactionSentinel,
            })
        );
        expect(originalMedia.restore).not.toHaveBeenCalled();
        expect(originalMedia.activate).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalledWith('Failed to read project file', 'error');
        expect(mocks.notifyUser).not.toHaveBeenCalledWith('Invalid project file format', 'error');
        expect(transactionSentinel.abandon).not.toHaveBeenCalled();
    });

    it('passes legacy embedded audioBuffers to applyImportedProjectData with their clip bufferId', async () => {
        const projectData = makeProjectData('Legacy Embedded Audio', {
            arrangement: { tracks: [makeAudioTrackWithAssetHash('legacy-hash')] },
            audioBuffers: {
                pcm: { sampleRate: 48_000, numberOfChannels: 1, channelData: ['AACAPw=='] },
            },
        });
        mocks.pickFiles.mockResolvedValue([new File([JSON.stringify(projectData)], 'legacy-embedded-audio.sourdaw')]);
        mocks.applyImportedProjectData.mockResolvedValue(true);

        await expect(pickAndImportProjectFile()).resolves.toBe(true);

        expect(mocks.applyImportedProjectData).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({
                    arrangement: expect.objectContaining({
                        tracks: [expect.objectContaining({ clips: [expect.objectContaining({ bufferId: 'pcm' })] })],
                    }),
                    audioBuffers: {
                        pcm: { sampleRate: 48_000, numberOfChannels: 1, channelData: ['AACAPw=='] },
                    },
                }),
            })
        );
    });

    it('restores legacy originalMedia archive bytes before applying and activates them after commit', async () => {
        const { bytes, hash, projectData, originalMediaArchive } = makeLegacyOriginalMediaFixture();
        const payload = { ...projectData, originalMedia: originalMediaArchive };
        mocks.pickFiles.mockResolvedValue([new File([JSON.stringify(payload)], 'legacy-originals.sourdaw')]);
        mocks.applyImportedProjectData.mockResolvedValue(true);

        await expect(pickAndImportProjectFile()).resolves.toBe(true);

        expect(originalMedia.restore).toHaveBeenCalledExactlyOnceWith(
            PROJECT_ID,
            new Map([[hash, bytes]]),
            expect.any(Function)
        );
        expect(mocks.applyImportedProjectData).toHaveBeenCalledOnce();
        expect(mocks.applyImportedProjectData).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({
                    version: 2,
                    meta: projectData.meta,
                    arrangement: projectData.arrangement,
                }),
                outgoingProject: 'save-closed-takes',
                shouldProceed: expect.any(Function),
                transaction: transactionSentinel,
            })
        );
        expect(originalMedia.activate).toHaveBeenCalledExactlyOnceWith(PROJECT_ID, [hash], expect.any(Function));
        const applyOrder = mocks.applyImportedProjectData.mock.invocationCallOrder[0]!;
        expect(originalMedia.restore.mock.invocationCallOrder[0]!).toBeLessThan(applyOrder);
        expect(originalMedia.activate.mock.invocationCallOrder[0]!).toBeGreaterThan(applyOrder);
        expect(transactionSentinel.abandon).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalledWith('Failed to read project file', 'error');
        expect(mocks.notifyUser).not.toHaveBeenCalledWith('Invalid project file format', 'error');
    });

    it('imports a legacy originalMedia archive when one referenced hash is unavailable', async () => {
        const availableBytes = new Uint8Array([10, 20, 30]);
        const unavailableBytes = new Uint8Array([40, 50, 60]);
        const availableHash = hashBytesSha256(availableBytes);
        const unavailableHash = hashBytesSha256(unavailableBytes);
        const projectData = makeProjectData('Legacy Partial Originals', {
            arrangement: {
                tracks: [
                    makeAudioTrackWithAssetHash(availableHash),
                    {
                        ...makeAudioTrackWithAssetHash(unavailableHash),
                        id: 'track-2',
                        clips: [
                            {
                                ...makeAudioTrackWithAssetHash(unavailableHash).clips[0]!,
                                id: 'clip-2',
                                trackId: 'track-2',
                            },
                        ],
                    },
                ],
            },
        });
        const payload = {
            ...projectData,
            originalMedia: {
                format: 'sourdaw-original-media-v1',
                assets: [{ hash: availableHash, bytes: bytesToBase64(availableBytes) }],
                unavailable: [unavailableHash],
            },
        };
        mocks.pickFiles.mockResolvedValue([new File([JSON.stringify(payload)], 'legacy-partial-originals.sourdaw')]);
        mocks.applyImportedProjectData.mockResolvedValue(true);

        await expect(pickAndImportProjectFile()).resolves.toBe(true);

        expect(originalMedia.restore).toHaveBeenCalledExactlyOnceWith(
            PROJECT_ID,
            new Map([[availableHash, availableBytes]]),
            expect.any(Function)
        );
        expect(originalMedia.activate).toHaveBeenCalledExactlyOnceWith(
            PROJECT_ID,
            [availableHash],
            expect.any(Function)
        );
    });

    it('restores a version-1 legacy archive under one minted canonical projectId shared by restore, apply, and activate', async () => {
        const { bytes, hash, projectData, originalMediaArchive } = makeLegacyOriginalMediaFixture();
        const payload = { ...projectData, version: 1, originalMedia: originalMediaArchive };
        mocks.pickFiles.mockResolvedValue([new File([JSON.stringify(payload)], 'legacy-v1.sourdaw')]);
        mocks.applyImportedProjectData.mockResolvedValue(true);

        await expect(pickAndImportProjectFile()).resolves.toBe(true);

        expect(originalMedia.restore).toHaveBeenCalledOnce();
        const mintedProjectId: unknown = originalMedia.restore.mock.calls[0]?.[0];
        expect(typeof mintedProjectId).toBe('string');
        if (typeof mintedProjectId !== 'string') {
            throw new TypeError('Expected restore to receive a string projectId');
        }
        expect(mintedProjectId).not.toBe(PROJECT_ID);
        expect(mintedProjectId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        expect(originalMedia.restore).toHaveBeenCalledWith(
            mintedProjectId,
            new Map([[hash, bytes]]),
            expect.any(Function)
        );
        const appliedInput = mocks.applyImportedProjectData.mock.calls[0]?.[0];
        expect(appliedInput?.data).toEqual(
            expect.objectContaining({
                version: 2,
                meta: expect.objectContaining({ projectId: mintedProjectId }),
            })
        );
        expect(originalMedia.activate).toHaveBeenCalledExactlyOnceWith(mintedProjectId, [hash], expect.any(Function));
        const applyOrder = mocks.applyImportedProjectData.mock.invocationCallOrder[0]!;
        expect(originalMedia.restore.mock.invocationCallOrder[0]!).toBeLessThan(applyOrder);
        expect(originalMedia.activate.mock.invocationCallOrder[0]!).toBeGreaterThan(applyOrder);
        expect(transactionSentinel.abandon).not.toHaveBeenCalled();
    });

    it.each([
        {
            mismatchCase: 'extra archive hash not referenced by clips',
            causeMessage: 'Project archive originals differ from its clip references',
        },
        {
            mismatchCase: 'clip assetHash missing from archive assets and unavailable',
            causeMessage: 'Project archive originals differ from its clip references',
        },
        {
            mismatchCase: 'invalid originalMedia format',
            causeMessage: 'Project original media archive is invalid',
        },
        {
            mismatchCase: 'duplicate asset hash',
            causeMessage: 'Project original media archive has an invalid entry',
        },
        {
            mismatchCase: 'unavailable hash overlapping media key',
            causeMessage: 'Project original media archive has an invalid unavailable hash',
        },
        {
            mismatchCase: 'different hash with equal asset count',
            causeMessage: 'Project archive originals differ from its clip references',
        },
    ])(
        'rejects a legacy archive with $mismatchCase before restore or replacement',
        async ({ mismatchCase, causeMessage }) => {
            const { hash, projectData, originalMediaArchive } = makeLegacyOriginalMediaFixture();
            const extraBytes = new Uint8Array([7, 8, 9]);
            const extraHash = hashBytesSha256(extraBytes);
            let originalMediaPayload: unknown;
            switch (mismatchCase) {
                case 'extra archive hash not referenced by clips':
                    originalMediaPayload = {
                        ...originalMediaArchive,
                        assets: [...originalMediaArchive.assets, { hash: extraHash, bytes: bytesToBase64(extraBytes) }],
                    };
                    break;
                case 'clip assetHash missing from archive assets and unavailable':
                    originalMediaPayload = { ...originalMediaArchive, assets: [] };
                    break;
                case 'invalid originalMedia format':
                    originalMediaPayload = { ...originalMediaArchive, format: 'sourdaw-original-media-v2' };
                    break;
                case 'duplicate asset hash':
                    originalMediaPayload = {
                        ...originalMediaArchive,
                        assets: [originalMediaArchive.assets[0], originalMediaArchive.assets[0]],
                    };
                    break;
                case 'unavailable hash overlapping media key':
                    originalMediaPayload = { ...originalMediaArchive, unavailable: [hash] };
                    break;
                case 'different hash with equal asset count':
                    originalMediaPayload = {
                        ...originalMediaArchive,
                        assets: [{ hash: extraHash, bytes: originalMediaArchive.assets[0]!.bytes }],
                    };
                    break;
                default:
                    throw new Error(`Unknown mismatch case: ${mismatchCase}`);
            }
            const openProject = openSong(false);
            mocks.projectStoreValue.value = openProject;
            mocks.pickFiles.mockResolvedValue([
                new File([JSON.stringify({ ...projectData, originalMedia: originalMediaPayload })], 'mismatch.sourdaw'),
            ]);

            await expect(pickAndImportProjectFile()).resolves.toBe(false);

            expect(originalMedia.restore).not.toHaveBeenCalled();
            expect(originalMedia.activate).not.toHaveBeenCalled();
            expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
            expect(transactionSentinel.abandon).toHaveBeenCalledOnce();
            expect(mocks.notifyUser).toHaveBeenCalledWith('Failed to read project file', 'error');
            expect(mocks.loggerError).toHaveBeenCalledOnce();
            expect(mocks.loggerError).toHaveBeenCalledWith(
                expect.objectContaining({ cause: expect.objectContaining({ message: causeMessage }) })
            );
        }
    );

    it('returns false without notifying or applying when legacy file text read finishes after withdrawal', async () => {
        const projectData = makeProjectData('Legacy Withdrawn Text');
        const file = new File([JSON.stringify(projectData)], 'legacy-withdrawn.sourdaw');
        const read = Promise.withResolvers<string>();
        vi.spyOn(file, 'text').mockReturnValue(read.promise);
        mocks.pickFiles.mockResolvedValue([file]);

        const importOperation = pickAndImportProjectFile();
        try {
            await vi.waitFor(() => expect(file.text).toHaveBeenCalledOnce());
            pendingProjectReplacements.withdraw();
        } finally {
            read.resolve(JSON.stringify(projectData));
        }

        await expect(importOperation).resolves.toBe(false);
        expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
        expect(originalMedia.restore).not.toHaveBeenCalled();
        expect(transactionSentinel.abandon).toHaveBeenCalledOnce();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('returns false without applying or activating when withdrawn during legacy originalMedia restore', async () => {
        const { projectData, originalMediaArchive } = makeLegacyOriginalMediaFixture();
        const payload = { ...projectData, originalMedia: originalMediaArchive };
        mocks.pickFiles.mockResolvedValue([new File([JSON.stringify(payload)], 'legacy-withdrawn-restore.sourdaw')]);
        originalMedia.restore.mockImplementationOnce(async () => {
            pendingProjectReplacements.withdraw();
        });

        await expect(pickAndImportProjectFile()).resolves.toBe(false);

        expect(originalMedia.restore).toHaveBeenCalledOnce();
        expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
        expect(originalMedia.activate).not.toHaveBeenCalled();
        expect(transactionSentinel.abandon).toHaveBeenCalledOnce();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('notifies invalid format without logging when legacy applyImportedProjectData rejects the data', async () => {
        mocks.pickFiles.mockResolvedValue([
            new File([JSON.stringify(makeProjectData('Legacy Rejected'))], 'legacy-rejected.sourdaw'),
        ]);
        mocks.applyImportedProjectData.mockResolvedValue(false);

        await expect(pickAndImportProjectFile()).resolves.toBe(false);

        expect(mocks.applyImportedProjectData).toHaveBeenCalledOnce();
        expect(mocks.notifyUser).toHaveBeenCalledWith('Invalid project file format', 'error');
        expect(mocks.loggerError).not.toHaveBeenCalled();
        expect(transactionSentinel.abandon).not.toHaveBeenCalled();
    });

    it('refuses valid bundle bytes when the existing same-owner original is corrupt', async () => {
        vi.stubGlobal('indexedDB', new IDBFactory());
        vi.stubGlobal('IDBKeyRange', IDBKeyRange);
        const nativeClone = structuredClone;
        vi.stubGlobal('structuredClone', (value: unknown) => {
            const cloned: unknown = nativeClone(value);
            if (
                typeof value === 'object' &&
                value !== null &&
                'blob' in value &&
                value.blob instanceof Blob &&
                typeof cloned === 'object' &&
                cloned !== null
            ) {
                Reflect.set(cloned, 'blob', value.blob.slice(0, value.blob.size, value.blob.type));
            }
            return cloned;
        });
        const { restoreProjectOriginalMedia } = await vi.importActual<
            typeof import('#/modules/Collaboration/useCases')
        >('#/modules/Collaboration/useCases');
        const bytes = new Uint8Array([1, 2, 3, 4]);
        const hash = hashBytesSha256(bytes);
        const data = makeProjectData('Imported original', {
            arrangement: {
                tracks: [
                    {
                        id: 'track',
                        name: 'Audio',
                        kind: 'audio',
                        clips: [
                            {
                                id: 'clip',
                                trackId: 'track',
                                name: 'Take',
                                startBeat: 0,
                                endBeat: 4,
                                type: 'audio',
                                bufferId: 'pcm',
                                assetHash: hash,
                                fadeInBeats: 0,
                                fadeOutBeats: 0,
                                gain: 1,
                                color: '#fff',
                                locked: false,
                                muted: false,
                            },
                        ],
                    },
                ],
            },
        });
        await restoreProjectOriginalMedia(PROJECT_ID, new Map([[hash, bytes]]), () => true);
        const database = await new Promise<IDBDatabase>((resolve, reject) => {
            const request = indexedDB.open('sourdaw-collaboration-original-assets');
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'));
        });
        try {
            const transaction = database.transaction('assets', 'readwrite');
            const store = transaction.objectStore('assets');
            const request = store.get(hash);
            request.onsuccess = () => {
                store.put({ ...request.result, blob: new Blob([new Uint8Array([1, 2, 3, 5])]) });
            };
            await new Promise<void>((resolve, reject) => {
                transaction.oncomplete = () => resolve();
                transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB transaction failed'));
            });
            const openProject = {
                ...openSong(false),
                projectId: PROJECT_ID,
                name: 'Open same-ID project',
                createdAt: 42,
            };
            mocks.projectStoreValue.value = openProject;
            const file = await buildPortableSourdawFile(data, {
                originalMedia: new Map([[hash, new Blob([bytes])]]),
            });
            mocks.pickFiles.mockResolvedValue([file]);
            originalMedia.restore.mockImplementationOnce(restoreProjectOriginalMedia);

            await expect(pickAndImportProjectFile()).resolves.toBe(false);

            expect(originalMedia.restore).toHaveBeenCalledExactlyOnceWith(
                PROJECT_ID,
                new Map([[hash, bytes]]),
                expect.any(Function)
            );
            expect(mocks.projectStoreValue.value).toBe(openProject);
            expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
            expect(originalMedia.activate).not.toHaveBeenCalled();

            const checkTx = database.transaction('assets', 'readonly');
            const storedRow = await new Promise<{ blob: Blob }>((resolve, reject) => {
                const req = checkTx.objectStore('assets').get(hash);
                req.onsuccess = () => resolve(req.result as { blob: Blob });
                req.onerror = () => reject(req.error ?? new Error('IDB read failed'));
            });
            const retainedBytes = new Uint8Array(await storedRow.blob.arrayBuffer());
            expect(Array.from(retainedBytes)).toEqual([1, 2, 3, 5]);
        } finally {
            database.close();
            vi.unstubAllGlobals();
        }
    });

    it.each(['missing', 'extra'] as const)(
        'refuses a bundle with %s originals before restoring or replacing the open project',
        async (mismatch) => {
            const bytes = new Uint8Array([1, 2, 3, 4]);
            const hash = hashBytesSha256(bytes);
            const data = makeProjectData('Imported original', {
                arrangement: {
                    tracks: [
                        {
                            id: 'track',
                            name: 'Audio',
                            kind: 'audio',
                            clips: [
                                {
                                    id: 'clip',
                                    trackId: 'track',
                                    name: 'Take',
                                    startBeat: 0,
                                    endBeat: 4,
                                    type: 'audio',
                                    bufferId: 'pcm',
                                    assetHash: hash,
                                    fadeInBeats: 0,
                                    fadeOutBeats: 0,
                                    gain: 1,
                                    color: '#fff',
                                    locked: false,
                                    muted: false,
                                },
                            ],
                        },
                    ],
                },
            });
            const baseFile = await buildPortableSourdawFile(data, {
                originalMedia: new Map([[hash, new Blob([bytes])]]),
            });
            const tamperedManifestFile = await rewriteManifest(baseFile, (manifest) => {
                if (mismatch === 'missing') {
                    return { ...manifest, originalMedia: [], unavailableOriginals: [] };
                }
                const extraHash = `sha256:${'2'.repeat(64)}`;
                return { ...manifest, unavailableOriginals: [extraHash] };
            });
            let tampered = tamperedManifestFile;
            if (mismatch === 'missing') {
                const parsedBundle = await readPortableBundleBlob(tamperedManifestFile);
                const strippedChunks: Uint8Array<ArrayBuffer>[] = [];
                const writer = createStreamingStoreZipWriter({
                    sink: (chunk) => {
                        strippedChunks.push(chunk);
                    },
                });
                for (const path of parsedBundle.entryOrder) {
                    if (path.startsWith('originals/')) {
                        continue;
                    }
                    const entryBytes = await parsedBundle.zip.readEntryBytes(path);
                    const crc = createCrc32();
                    crc.update(entryBytes);
                    await writer.beginEntry({ path, byteLength: entryBytes.byteLength, crc32: crc.digest() });
                    await writer.write(entryBytes);
                    await writer.endEntry();
                }
                await writer.finish();
                tampered = new File([concatBundleChunks(strippedChunks)], tamperedManifestFile.name, {
                    type: 'application/octet-stream',
                });
            }
            const openProject = { ...openSong(false), name: 'Open project', createdAt: 42 };
            mocks.projectStoreValue.value = openProject;
            mocks.pickFiles.mockResolvedValue([tampered]);

            await expect(pickAndImportProjectFile()).resolves.toBe(false);

            expect(originalMedia.restore).not.toHaveBeenCalled();
            expect(originalMedia.activate).not.toHaveBeenCalled();
            expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
            expect(mocks.projectStoreValue.value).toBe(openProject);
            expect(mocks.loggerError).toHaveBeenCalledWith(
                expect.objectContaining({
                    cause: expect.objectContaining({
                        message: 'Portable project manifest original media coverage disagrees with snapshot references',
                    }),
                })
            );
        }
    );

    it('notifies the user and returns false when the decoded data is rejected by applyImportedProjectData', async () => {
        mocks.pickFiles.mockResolvedValue([await buildPortableSourdawFile(makeProjectData('Rejected'))]);
        mocks.applyImportedProjectData.mockResolvedValue(false);

        await expect(pickAndImportProjectFile()).resolves.toBe(false);

        expect(mocks.notifyUser).toHaveBeenCalledWith('Invalid project file format', 'error');
        expect(mocks.loggerError).not.toHaveBeenCalled();
    });

    it('does not blame the file when the open destroyed the session', async () => {
        mocks.pickFiles.mockResolvedValue([await buildPortableSourdawFile(makeProjectData('Destroyed'))]);
        mocks.applyImportedProjectData.mockResolvedValue(false);
        projectLoadFailureStore.set({ message: 'session gone', projectName: 'Half Finished Song' });

        await expect(pickAndImportProjectFile()).resolves.toBe(false);

        expect(mocks.notifyUser).not.toHaveBeenCalledWith('Invalid project file format', 'error');
    });

    it('notifies, logs, and abandons when non-ZIP content is not valid JSON', async () => {
        mocks.pickFiles.mockResolvedValue([new File(['not-a-zip'], 'broken.sourdaw')]);

        await expect(pickAndImportProjectFile()).resolves.toBe(false);

        expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
        expect(mocks.notifyUser).toHaveBeenCalledWith('Failed to read project file', 'error');
        expect(mocks.loggerError).toHaveBeenCalledOnce();
        expect(mocks.loggerError).toHaveBeenCalledWith(
            expect.objectContaining({ message: 'Import error', cause: expect.any(SyntaxError) })
        );
        expect(transactionSentinel.abandon).toHaveBeenCalledOnce();
    });

    it('routes PK-prefixed corrupt archives to the ZIP reader without falling back to legacy JSON', async () => {
        const truncatedZipBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x01]);
        mocks.pickFiles.mockResolvedValue([new File([truncatedZipBytes], 'truncated.sourdaw')]);

        await expect(pickAndImportProjectFile()).resolves.toBe(false);

        expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
        expect(mocks.notifyUser).toHaveBeenCalledWith('Failed to read project file', 'error');
        expect(transactionSentinel.abandon).toHaveBeenCalledOnce();
        expect(mocks.loggerError).toHaveBeenCalledOnce();
        const cause: unknown = mocks.loggerError.mock.calls[0]?.[0]?.cause;
        expect(cause).toBeInstanceOf(Error);
        expect(cause).not.toBeInstanceOf(SyntaxError);
        expect(mocks.loggerError).toHaveBeenCalledWith(
            expect.objectContaining({
                cause: expect.objectContaining({ message: expect.stringMatching(/ZIP/i) }),
            })
        );
    });

    it('notifies and logs when reading the file slice rejects', async () => {
        const file = await buildPortableSourdawFile(makeProjectData('Unreadable'));
        const readFailure = new Error('disk read failed');
        vi.spyOn(file, 'slice').mockImplementation(() => {
            throw readFailure;
        });
        mocks.pickFiles.mockResolvedValue([file]);

        await expect(pickAndImportProjectFile()).resolves.toBe(false);

        expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
        expect(mocks.notifyUser).toHaveBeenCalledWith('Failed to read project file', 'error');
        expect(mocks.loggerError).toHaveBeenCalledWith(expect.objectContaining({ cause: readFailure }));
        expect(transactionSentinel.abandon).toHaveBeenCalledOnce();
    });

    it('warns on unresolved external reference assets after importing', async () => {
        const bytes = new Uint8Array([1, 2, 3, 4]);
        const hash = hashBytesSha256(bytes);
        const data = makeProjectData('Ref Song', {
            arrangement: {
                tracks: [
                    {
                        id: 'track',
                        name: 'Audio',
                        kind: 'audio',
                        clips: [
                            {
                                id: 'clip',
                                trackId: 'track',
                                name: 'Ref Take',
                                startBeat: 0,
                                endBeat: 4,
                                type: 'audio',
                                bufferId: 'pcm-ref',
                                assetHash: hash,
                                fadeInBeats: 0,
                                fadeOutBeats: 0,
                                gain: 1,
                                color: '#fff',
                                locked: false,
                                muted: false,
                            },
                        ],
                    },
                ],
            },
        });
        const baseFile = await buildPortableSourdawFile(data, {
            originalMedia: new Map([[hash, new Blob([bytes])]]),
        });
        const refFile = await rewriteManifest(baseFile, (manifest) => ({
            ...manifest,
            originalMedia: manifest.originalMedia.map((orig) => ({ ...orig, mode: 'reference' })),
        }));
        const zipReader = await readPortableBundleBlob(refFile);
        const strippedChunks: Uint8Array<ArrayBuffer>[] = [];
        const writer = createStreamingStoreZipWriter({
            sink: (chunk) => {
                strippedChunks.push(chunk);
            },
        });
        for (const path of zipReader.entryOrder) {
            if (path.startsWith('originals/')) {
                continue;
            }
            const entryBytes = await zipReader.zip.readEntryBytes(path);
            const crc = createCrc32();
            crc.update(entryBytes);
            await writer.beginEntry({ path, byteLength: entryBytes.byteLength, crc32: crc.digest() });
            await writer.write(entryBytes);
            await writer.endEntry();
        }
        await writer.finish();
        mocks.pickFiles.mockResolvedValue([new File([concatBundleChunks(strippedChunks)], 'ref.sourdaw')]);
        mocks.applyImportedProjectData.mockResolvedValue(true);

        await expect(pickAndImportProjectFile()).resolves.toBe(true);

        expect(mocks.notifyUser).toHaveBeenCalledWith(
            expect.stringContaining('1 external original media reference(s)'),
            'warning'
        );
    });

    it('warns on unresolved external reference audio assets after importing', async () => {
        const samples = new Float32Array([0.1, -0.2, 0.3, -0.4]);
        const data = makeProjectData('Ref Audio Song', {
            arrangement: {
                tracks: [
                    {
                        id: 'track',
                        name: 'Audio',
                        kind: 'audio',
                        clips: [
                            {
                                id: 'clip',
                                trackId: 'track',
                                name: 'Ref Audio Take',
                                startBeat: 0,
                                endBeat: 4,
                                type: 'audio',
                                bufferId: 'pcm-ref-audio',
                                fadeInBeats: 0,
                                fadeOutBeats: 0,
                                gain: 1,
                                color: '#fff',
                                locked: false,
                                muted: false,
                            },
                        ],
                    },
                ],
            },
        });
        const baseFile = await buildPortableSourdawFile(data, {
            audioBuffers: {
                'pcm-ref-audio': {
                    sampleRate: 48_000,
                    numberOfChannels: 1,
                    length: samples.length,
                    readChannelSlice: (_ch, start, count) => samples.subarray(start, start + count),
                },
            },
        });
        const refFile = await rewriteManifest(baseFile, (manifest) => ({
            ...manifest,
            assets: manifest.assets.map((asset) => ({ ...asset, mode: 'reference' })),
        }));
        const zipReader = await readPortableBundleBlob(refFile);
        const strippedChunks: Uint8Array<ArrayBuffer>[] = [];
        const writer = createStreamingStoreZipWriter({
            sink: (chunk) => {
                strippedChunks.push(chunk);
            },
        });
        for (const path of zipReader.entryOrder) {
            if (path.startsWith('media/')) {
                continue;
            }
            const entryBytes = await zipReader.zip.readEntryBytes(path);
            const crc = createCrc32();
            crc.update(entryBytes);
            await writer.beginEntry({ path, byteLength: entryBytes.byteLength, crc32: crc.digest() });
            await writer.write(entryBytes);
            await writer.endEntry();
        }
        await writer.finish();
        mocks.pickFiles.mockResolvedValue([new File([concatBundleChunks(strippedChunks)], 'ref-audio.sourdaw')]);
        mocks.applyImportedProjectData.mockResolvedValue(true);

        await expect(pickAndImportProjectFile()).resolves.toBe(true);

        expect(mocks.notifyUser).toHaveBeenCalledWith(
            expect.stringContaining('1 external audio reference(s)'),
            'warning'
        );
    });

    it('isolates post-commit original media activation failure without returning false or blaming the file', async () => {
        const bytes = new Uint8Array([1, 2, 3, 4]);
        const hash = hashBytesSha256(bytes);
        const data = makeProjectData('Activate Warning', {
            arrangement: {
                tracks: [
                    {
                        id: 'track',
                        name: 'Audio',
                        kind: 'audio',
                        clips: [
                            {
                                id: 'clip',
                                trackId: 'track',
                                name: 'Take',
                                startBeat: 0,
                                endBeat: 4,
                                type: 'audio',
                                bufferId: 'pcm',
                                assetHash: hash,
                                fadeInBeats: 0,
                                fadeOutBeats: 0,
                                gain: 1,
                                color: '#fff',
                                locked: false,
                                muted: false,
                            },
                        ],
                    },
                ],
            },
        });
        const file = await buildPortableSourdawFile(data, {
            originalMedia: new Map([[hash, new Blob([bytes])]]),
        });
        mocks.pickFiles.mockResolvedValue([file]);
        mocks.applyImportedProjectData.mockResolvedValue(true);
        originalMedia.activate.mockRejectedValueOnce(new Error('activation IDB error'));

        await expect(pickAndImportProjectFile()).resolves.toBe(true);

        expect(mocks.notifyUser).toHaveBeenCalledWith(
            expect.stringContaining('activating imported original media failed'),
            'warning'
        );
        expect(mocks.notifyUser).not.toHaveBeenCalledWith('Failed to read project file', 'error');
        expect(transactionSentinel.abandon).not.toHaveBeenCalled();
    });

    it('pre-saves a dirty open project before replacing it with the import', async () => {
        mocks.pickFiles.mockResolvedValue([await buildPortableSourdawFile(makeProjectData('Imported Song'))]);
        mocks.applyImportedProjectData.mockResolvedValue(true);
        mocks.projectStoreValue.value = openSong(true);

        let resolveSave: ((value: boolean) => void) | undefined;
        mocks.saveProject.mockImplementation(
            () =>
                new Promise<boolean>((resolve) => {
                    resolveSave = (value) => {
                        mocks.projectStoreValue.value = openSong(false);
                        resolve(value);
                    };
                })
        );

        const importOperation = pickAndImportProjectFile();
        await vi.waitFor(() => expect(mocks.saveProject).toHaveBeenCalledOnce());
        expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();

        resolveSave?.(true);
        await expect(importOperation).resolves.toBe(true);
        expect(mocks.applyImportedProjectData).toHaveBeenCalledOnce();
    });

    it('aborts the import when the user cancels after a pre-save that leaves the project dirty', async () => {
        mocks.pickFiles.mockResolvedValue([await buildPortableSourdawFile(makeProjectData('Imported Song'))]);
        mocks.projectStoreValue.value = openSong(true);
        mocks.saveProject.mockResolvedValue(true);

        await expect(pickAndImportProjectFile()).resolves.toBe(false);

        expect(mocks.saveProject).toHaveBeenCalledOnce();
        expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
        expect(mocks.runProjectLoadTransaction).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('aborts the import when the user cancels after the pre-save of the dirty open project fails', async () => {
        mocks.pickFiles.mockResolvedValue([await buildPortableSourdawFile(makeProjectData('Imported Song'))]);
        mocks.projectStoreValue.value = openSong(true);
        mocks.saveProject.mockResolvedValue(false);

        await expect(pickAndImportProjectFile()).resolves.toBe(false);

        expect(mocks.saveProject).toHaveBeenCalledOnce();
        expect(mocks.confirmUser).toHaveBeenCalledOnce();
        expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
        expect(mocks.runProjectLoadTransaction).not.toHaveBeenCalled();
    });

    it("imports as a discard when the user chose Don't Save after the pre-save failed", async () => {
        const projectData = makeProjectData('Imported Song');
        mocks.pickFiles.mockResolvedValue([await buildPortableSourdawFile(projectData)]);
        mocks.applyImportedProjectData.mockResolvedValue(true);
        mocks.projectStoreValue.value = openSong(true);
        mocks.saveProject.mockResolvedValue(false);
        mocks.confirmUser.mockResolvedValue(true);

        await expect(pickAndImportProjectFile()).resolves.toBe(true);

        expect(mocks.applyImportedProjectData).toHaveBeenCalledWith(
            expect.objectContaining({ data: projectData, outgoingProject: 'discard' })
        );
    });

    it('pre-saves an open project whose mark reads clean, once and without a question', async () => {
        mocks.pickFiles.mockResolvedValue([await buildPortableSourdawFile(makeProjectData('Clean'))]);
        mocks.applyImportedProjectData.mockResolvedValue(true);
        mocks.projectStoreValue.value = openSong(false);

        await expect(pickAndImportProjectFile()).resolves.toBe(true);

        expect(mocks.saveProject).toHaveBeenCalledOnce();
        expect(mocks.confirmUser).not.toHaveBeenCalled();
    });

    it('keeps a clean-marked project open when its pre-save fails and the user cancels', async () => {
        mocks.pickFiles.mockResolvedValue([await buildPortableSourdawFile(makeProjectData('Clean'))]);
        mocks.projectStoreValue.value = openSong(false);
        mocks.saveProject.mockResolvedValue(false);

        await expect(pickAndImportProjectFile()).resolves.toBe(false);

        expect(mocks.confirmUser).toHaveBeenCalledOnce();
        expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
    });

    it.each([
        ['with no project yet', { initialized: false, loading: false }],
        ['while a load is in flight', { initialized: false, loading: true }],
        ['while another project loads over an open one', { initialized: true, loading: true }],
    ])('imports without a save %s', async (_state, flags) => {
        mocks.pickFiles.mockResolvedValue([await buildPortableSourdawFile(makeProjectData('No Save'))]);
        mocks.applyImportedProjectData.mockResolvedValue(true);
        mocks.projectStoreValue.value = { ...openSong(false), ...flags };

        await expect(pickAndImportProjectFile()).resolves.toBe(true);

        expect(mocks.saveProject).not.toHaveBeenCalled();
    });

    it('imports without a save after a failed load whose mark reads clean', async () => {
        mocks.pickFiles.mockResolvedValue([await buildPortableSourdawFile(makeProjectData('After Failure'))]);
        mocks.applyImportedProjectData.mockResolvedValue(true);
        mocks.projectStoreValue.value = openSong(false);
        projectLoadFailureStore.set({ message: 'The project failed to open.', projectName: 'Open Song' });

        await expect(pickAndImportProjectFile()).resolves.toBe(true);

        expect(mocks.saveProject).not.toHaveBeenCalled();
    });

    it('still pre-saves after a failed load whose mark is on, and stays when the save fails', async () => {
        mocks.pickFiles.mockResolvedValue([await buildPortableSourdawFile(makeProjectData('After Dirty Failure'))]);
        mocks.projectStoreValue.value = openSong(true);
        mocks.saveProject.mockResolvedValue(false);
        projectLoadFailureStore.set({ message: 'The project failed to open.', projectName: 'Open Song' });

        await expect(pickAndImportProjectFile()).resolves.toBe(false);

        expect(mocks.saveProject).toHaveBeenCalledOnce();
        expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
    });

    describe('when the open project is chosen while the import is pending', () => {
        it('does not start the import once its pre-save finishes', async () => {
            mocks.pickFiles.mockResolvedValue([await buildPortableSourdawFile(makeProjectData('Withdrawn'))]);
            mocks.projectStoreValue.value = openSong(true);
            const save = Promise.withResolvers<boolean>();
            mocks.saveProject.mockImplementationOnce(() => {
                mocks.projectStoreValue.value = openSong(false);
                return save.promise;
            });

            const importOperation = pickAndImportProjectFile();
            await vi.waitFor(() => expect(mocks.saveProject).toHaveBeenCalledOnce());
            pendingProjectReplacements.withdraw();
            save.resolve(true);

            await expect(importOperation).resolves.toBe(false);
            expect(mocks.runProjectLoadTransaction).not.toHaveBeenCalled();
            expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
            expect(mocks.notifyUser).not.toHaveBeenCalled();
        });

        it('does not hand over a file whose read finishes after the choice', async () => {
            const file = await buildPortableSourdawFile(makeProjectData('Withdrawn Read'));
            const read = Promise.withResolvers<ArrayBuffer>();
            const sliceStub = { arrayBuffer: () => read.promise } as Blob;
            vi.spyOn(file, 'slice').mockReturnValue(sliceStub);
            mocks.pickFiles.mockResolvedValue([file]);

            const importOperation = pickAndImportProjectFile();
            await vi.waitFor(() => expect(file.slice).toHaveBeenCalledOnce());
            pendingProjectReplacements.withdraw();
            read.resolve(new ArrayBuffer(0));

            await expect(importOperation).resolves.toBe(false);
            expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
            expect(mocks.notifyUser).not.toHaveBeenCalled();
        });

        it('hands the replacement a check that the choice turns false, and does not blame the file', async () => {
            mocks.pickFiles.mockResolvedValue([await buildPortableSourdawFile(makeProjectData('Check'))]);
            mocks.applyImportedProjectData.mockImplementationOnce(({ shouldProceed }) => {
                expect(shouldProceed?.()).toBe(true);
                pendingProjectReplacements.withdraw();
                return Promise.resolve(shouldProceed?.() ?? true);
            });

            await expect(pickAndImportProjectFile()).resolves.toBe(false);

            expect(mocks.applyImportedProjectData).toHaveBeenCalledOnce();
            expect(mocks.notifyUser).not.toHaveBeenCalled();
        });
    });

    describe('newer project version refusal', () => {
        async function buildPortableFileWithRawSnapshot(snapshotObject: Record<string, unknown>): Promise<File> {
            const snapshotBytes = new TextEncoder().encode(JSON.stringify(snapshotObject));
            const snapshotHash = hashBytesSha256(snapshotBytes);
            const snapshotPath = `snapshot.${snapshotHash.slice('sha256:'.length)}.json`;
            const manifest = {
                format: 'sourdaw-portable-v1',
                version: 1,
                projectId: PROJECT_ID,
                snapshot: { path: snapshotPath, contentHash: snapshotHash, byteLength: snapshotBytes.byteLength },
                assets: [],
                missingBufferIds: [],
                originalMedia: [],
                unavailableOriginals: [],
            };
            const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
            const chunks: Uint8Array<ArrayBuffer>[] = [];
            const writer = createStreamingStoreZipWriter({
                sink: (chunk) => {
                    chunks.push(chunk);
                },
            });

            for (const entry of [
                { path: snapshotPath, bytes: snapshotBytes },
                { path: 'manifest.json', bytes: manifestBytes },
            ]) {
                const crc = createCrc32();
                crc.update(entry.bytes);
                await writer.beginEntry({
                    path: entry.path,
                    byteLength: entry.bytes.byteLength,
                    crc32: crc.digest(),
                });
                await writer.write(entry.bytes);
                await writer.endEntry();
            }
            await writer.finish();
            return new File([concatBundleChunks(chunks)], 'future.sourdaw', { type: 'application/octet-stream' });
        }

        it('refuses a higher-version flat JSON .sourdaw file with changed body fields and shows the web reload notice', async () => {
            const hadSourdaw = 'sourdaw' in window;
            const previousSourdaw = Reflect.get(window, 'sourdaw');
            Reflect.deleteProperty(window, 'sourdaw');
            try {
                mocks.projectStoreValue.value = openSong(false);
                mocks.pickFiles.mockResolvedValue([
                    new File(
                        [JSON.stringify({ version: CURRENT_PROJECT_VERSION + 1, unknownFutureBody: true })],
                        'future.sourdaw'
                    ),
                ]);

                await expect(pickAndImportProjectFile()).resolves.toBe(false);

                expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
                expect(mocks.notifyUser).toHaveBeenCalledWith(
                    'This project was made with a newer version of Sourdaw. Reload the page to update and open it.',
                    'error'
                );
                expect(mocks.notifyUser).not.toHaveBeenCalledWith('Invalid project file format', 'error');
            } finally {
                if (hadSourdaw) {
                    Object.defineProperty(window, 'sourdaw', { configurable: true, value: previousSourdaw });
                }
            }
        });

        it('shows the desktop update notice for a higher-version flat JSON .sourdaw file when running on desktop', async () => {
            const hadSourdaw = 'sourdaw' in window;
            const previousSourdaw = Reflect.get(window, 'sourdaw');
            Object.defineProperty(window, 'sourdaw', { configurable: true, value: {} });
            try {
                mocks.pickFiles.mockResolvedValue([
                    new File([JSON.stringify({ version: CURRENT_PROJECT_VERSION + 1 })], 'future-desktop.sourdaw'),
                ]);

                await expect(pickAndImportProjectFile()).resolves.toBe(false);

                expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
                expect(mocks.notifyUser).toHaveBeenCalledWith(
                    'This project was made with a newer version of Sourdaw. Update the app to open it.',
                    'error'
                );
            } finally {
                if (hadSourdaw) {
                    Object.defineProperty(window, 'sourdaw', { configurable: true, value: previousSourdaw });
                } else {
                    Reflect.deleteProperty(window, 'sourdaw');
                }
            }
        });

        async function buildPortableFileWithRawManifest(manifestObject: Record<string, unknown>): Promise<File> {
            const manifestBytes = new TextEncoder().encode(JSON.stringify(manifestObject));
            const chunks: Uint8Array<ArrayBuffer>[] = [];
            const writer = createStreamingStoreZipWriter({
                sink: (chunk) => {
                    chunks.push(chunk);
                },
            });
            const crc = createCrc32();
            crc.update(manifestBytes);
            await writer.beginEntry({
                path: 'manifest.json',
                byteLength: manifestBytes.byteLength,
                crc32: crc.digest(),
            });
            await writer.write(manifestBytes);
            await writer.endEntry();
            await writer.finish();
            return new File([concatBundleChunks(chunks)], 'manifest-only.sourdaw', {
                type: 'application/octet-stream',
            });
        }

        it('refuses a portable ZIP .sourdaw with a newer manifest format or version without mutating', async () => {
            const baseFile = await buildPortableSourdawFile(makeProjectData('Base'));
            const newerFormatFile = await rewriteManifest(baseFile, (manifest) => ({
                ...manifest,
                format: 'sourdaw-portable-v2',
            }));
            mocks.pickFiles.mockResolvedValueOnce([newerFormatFile]);

            await expect(pickAndImportProjectFile()).resolves.toBe(false);

            expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
            expect(originalMedia.restore).not.toHaveBeenCalled();
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                'This project was made with a newer version of Sourdaw. Reload the page to update and open it.',
                'error'
            );
        });

        it.each<[string, Record<string, unknown>]>([
            ['v1 manifest with version 2', { format: 'sourdaw-portable-v1', version: 2, futureBody: true }],
            ['v2 manifest missing v1 fields', { format: 'sourdaw-portable-v2', futureBody: true }],
        ])(
            'refuses a portable ZIP .sourdaw carrying %s even when v1 fields are absent',
            async (_label, manifestObject) => {
                const futureManifestFile = await buildPortableFileWithRawManifest(manifestObject);
                mocks.pickFiles.mockResolvedValueOnce([futureManifestFile]);

                await expect(pickAndImportProjectFile()).resolves.toBe(false);

                expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
                expect(originalMedia.restore).not.toHaveBeenCalled();
                expect(mocks.notifyUser).toHaveBeenCalledWith(
                    'This project was made with a newer version of Sourdaw. Reload the page to update and open it.',
                    'error'
                );
            }
        );

        it('refuses a damaged portable manifest (version 0) with the generic read-error toast', async () => {
            const damagedManifestFile = await buildPortableFileWithRawManifest({
                format: 'sourdaw-portable-v1',
                version: 0,
            });
            mocks.pickFiles.mockResolvedValueOnce([damagedManifestFile]);

            await expect(pickAndImportProjectFile()).resolves.toBe(false);

            expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
            expect(mocks.notifyUser).toHaveBeenCalledWith('Failed to read project file', 'error');
            expect(mocks.notifyUser).not.toHaveBeenCalledWith(
                'This project was made with a newer version of Sourdaw. Reload the page to update and open it.',
                'error'
            );
        });

        it('refuses a v1 portable ZIP .sourdaw carrying a newer snapshot version without mutating', async () => {
            const futureSnapshotFile = await buildPortableFileWithRawSnapshot({
                version: CURRENT_PROJECT_VERSION + 1,
                meta: { projectId: PROJECT_ID, name: 'Future Song' },
            });
            mocks.pickFiles.mockResolvedValueOnce([futureSnapshotFile]);

            await expect(pickAndImportProjectFile()).resolves.toBe(false);

            expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
            expect(originalMedia.restore).not.toHaveBeenCalled();
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                'This project was made with a newer version of Sourdaw. Reload the page to update and open it.',
                'error'
            );
        });

        it('still notifies "Failed to read project file" for truncated JSON files', async () => {
            mocks.pickFiles.mockResolvedValueOnce([new File(['{"version": 3, "meta":'], 'truncated.sourdaw')]);

            await expect(pickAndImportProjectFile()).resolves.toBe(false);

            expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
            expect(mocks.notifyUser).toHaveBeenCalledWith('Failed to read project file', 'error');
        });
    });
});
