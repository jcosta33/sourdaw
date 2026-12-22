import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { branchStore } from '#/modules/CrdtDocument/stores';

import { branchListFixture } from '../../../../__tests__/branchListFixture';
import { projectOriginalMediaPort } from '../../../../ports/projectOriginalMediaPort';
import { projectLoadFailureStore } from '../../../../stores/projectLoadFailureStore';
import { pendingProjectReplacements } from '../../pendingProjectReplacements';
import { pickAndImportProjectFile } from '../pickAndImportProjectFile';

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
                    outgoingProject?: string;
                    shouldProceed?: () => boolean;
                    transaction?: unknown;
                }) => Promise<boolean>
            >(),
        notifyUser: vi.fn<(message: string, level?: 'info' | 'success' | 'warning' | 'error') => void>(),
        loggerError: vi.fn<(error: Error) => void>(),
        saveProject: vi.fn<() => Promise<boolean>>(),
        confirmUser: vi.fn<() => Promise<boolean>>(),
        projectStoreValue,
    };
});

const originalMedia = vi.hoisted(() => ({
    restore: vi.fn(),
    activate: vi.fn(),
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

// The Don't Save dialog's answer; Cancel unless a case chooses otherwise.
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
    },
}));

function makeFile(content: string, name = 'song.sourdaw'): File {
    return new File([content], name);
}

function openSong(dirty: boolean) {
    return { name: 'Open Song', createdAt: 1, dirty, initialized: true, loading: false };
}

describe('pickAndImportProjectFile', () => {
    beforeEach(() => {
        vi.clearAllMocks();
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

        expect(mocks.pickFiles).toHaveBeenCalledWith({
            multiple: false,
            filters: [{ name: 'Sourdaw Project', extensions: ['sourdaw'] }],
        });
        expect(mocks.runProjectLoadTransaction).not.toHaveBeenCalled();
        expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('asks about the other branches after a failed load and keeps them on Cancel', async () => {
        mocks.projectStoreValue.value = openSong(false);
        projectLoadFailureStore.set({ message: 'The project failed to open.', projectName: 'Open Song' });
        branchStore.set(branchListFixture('Idea'));
        mocks.pickFiles.mockResolvedValue([makeFile(JSON.stringify({ version: 1, meta: { name: 'My Song' } }))]);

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

    it('parses the selected file and delegates the decoded data to applyImportedProjectData', async () => {
        const projectJson = { version: 1, meta: { name: 'My Song' } };
        mocks.pickFiles.mockResolvedValue([makeFile(JSON.stringify(projectJson))]);
        mocks.applyImportedProjectData.mockResolvedValue(true);

        await expect(pickAndImportProjectFile()).resolves.toBe(true);

        expect(mocks.runProjectLoadTransaction).toHaveBeenCalledTimes(1);
        expect(mocks.applyImportedProjectData).toHaveBeenCalledWith({
            data: projectJson,
            outgoingProject: 'save-closed-takes',
            shouldProceed: expect.any(Function),
            transaction: transactionSentinel,
        });
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('restores an additive raw-media archive before publishing the imported project', async () => {
        const bytes = new Uint8Array([1, 2, 3, 4]);
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
        const hash = `sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
        const data = {
            version: 2,
            meta: {
                projectId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                name: 'Imported original',
                createdAt: 1,
                updatedAt: 1,
                keyRoot: 0,
                scaleName: 'Major',
                tuning: { name: '12-TET', frequencies: [] },
            },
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
            originalMedia: {
                format: 'sourdaw-original-media-v1',
                assets: [{ hash, bytes: btoa(String.fromCharCode(...bytes)) }],
                unavailable: [],
            },
        };
        mocks.pickFiles.mockResolvedValue([makeFile(JSON.stringify(data))]);
        mocks.applyImportedProjectData.mockResolvedValue(true);

        await expect(pickAndImportProjectFile()).resolves.toBe(true);

        expect(originalMedia.restore).toHaveBeenCalledExactlyOnceWith(
            data.meta.projectId,
            new Map([[hash, bytes]]),
            expect.any(Function)
        );
        expect(mocks.applyImportedProjectData).toHaveBeenCalledOnce();
        expect(originalMedia.activate).toHaveBeenCalledExactlyOnceWith(
            data.meta.projectId,
            [hash],
            expect.any(Function)
        );
    });

    it('normalizes a legacy project once so its originals and replacement share one identity', async () => {
        const bytes = new Uint8Array([5, 6, 7, 8]);
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
        const hash = `sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
        const legacy = {
            version: 1,
            name: 'Legacy original',
            createdAt: 1,
            updatedAt: 1,
            tracks: {
                selectedTrackId: null,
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
            originalMedia: {
                format: 'sourdaw-original-media-v1',
                assets: [{ hash, bytes: btoa(String.fromCharCode(...bytes)) }],
                unavailable: [],
            },
        };
        mocks.pickFiles.mockResolvedValue([makeFile(JSON.stringify(legacy))]);
        mocks.applyImportedProjectData.mockResolvedValue(true);

        await expect(pickAndImportProjectFile()).resolves.toBe(true);

        const restoredProjectId: unknown = originalMedia.restore.mock.calls[0]?.[0];
        expect(restoredProjectId).toEqual(expect.any(String));
        const applied = mocks.applyImportedProjectData.mock.calls[0]?.[0]?.data;
        expect(applied).toMatchObject({ version: 2, meta: { projectId: restoredProjectId } });
        expect(originalMedia.activate).toHaveBeenCalledExactlyOnceWith(restoredProjectId, [hash], expect.any(Function));
    });

    it('refuses corrupt embedded originals through production restoration without changing the open same-ID owner', async () => {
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
                Reflect.set(cloned, 'blob', value.blob.slice());
            }
            return cloned;
        });
        const { restoreProjectOriginalMedia } = await vi.importActual<
            typeof import('#/modules/Collaboration/useCases')
        >('#/modules/Collaboration/useCases');
        const projectId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
        const original = async (text: string) => {
            const bytes = new TextEncoder().encode(text);
            const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
            return {
                hash: `sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')}`,
                bytes,
            };
        };
        const existing = await original('open-project-original');
        const first = await original('incoming-first-original');
        const second = await original('incoming-second-original');
        let database: IDBDatabase | undefined;
        try {
            await restoreProjectOriginalMedia(projectId, new Map([[existing.hash, existing.bytes]]), () => true);
            database = await new Promise<IDBDatabase>((resolve, reject) => {
                const request = indexedDB.open('sourdaw-collaboration-original-assets');
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
            });
            const snapshot = async () => {
                if (!database) {
                    throw new Error('Expected durable original database');
                }
                const stores = Array.from(database.objectStoreNames);
                const transaction = database.transaction(stores, 'readonly');
                const values = stores.map(
                    (store) =>
                        new Promise<unknown[]>((resolve, reject) => {
                            const request = transaction.objectStore(store).getAll();
                            request.onsuccess = () => resolve(request.result);
                            request.onerror = () => reject(request.error);
                        })
                );
                const complete = new Promise<void>((resolve, reject) => {
                    transaction.oncomplete = () => resolve();
                    transaction.onabort = () => reject(transaction.error);
                    transaction.onerror = () => reject(transaction.error);
                });
                const result = await Promise.all(values);
                await complete;
                return JSON.stringify(result);
            };
            const before = await snapshot();
            const openProject = { ...openSong(false), projectId, name: 'Open same-ID project', createdAt: 42 };
            mocks.projectStoreValue.value = openProject;
            const data = {
                version: 2,
                meta: {
                    projectId,
                    name: 'Incoming',
                    createdAt: 1,
                    updatedAt: 1,
                    keyRoot: 0,
                    scaleName: 'Major',
                    tuning: { name: '12-TET', frequencies: [] },
                },
                arrangement: {
                    tracks: [
                        {
                            id: 'track',
                            name: 'Audio',
                            kind: 'audio',
                            clips: [first, second].map(({ hash }, index) => ({
                                id: `clip-${index}`,
                                trackId: 'track',
                                name: 'Take',
                                startBeat: index * 4,
                                endBeat: (index + 1) * 4,
                                type: 'audio',
                                bufferId: `pcm-${index}`,
                                assetHash: hash,
                                fadeInBeats: 0,
                                fadeOutBeats: 0,
                                gain: 1,
                                color: '#fff',
                                locked: false,
                                muted: false,
                            })),
                        },
                    ],
                },
                originalMedia: {
                    format: 'sourdaw-original-media-v1',
                    assets: [
                        { hash: first.hash, bytes: btoa(String.fromCharCode(...first.bytes)) },
                        { hash: second.hash, bytes: btoa('corrupt-second-original') },
                    ],
                    unavailable: [],
                },
            };
            mocks.pickFiles.mockResolvedValue([makeFile(JSON.stringify(data))]);
            originalMedia.restore.mockImplementationOnce(restoreProjectOriginalMedia);

            await expect(pickAndImportProjectFile()).resolves.toBe(false);

            expect(mocks.projectStoreValue.value).toBe(openProject);
            expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
            expect(originalMedia.activate).not.toHaveBeenCalled();
            expect(mocks.notifyUser).toHaveBeenCalledWith('Failed to read project file', 'error');
            expect(await snapshot()).toBe(before);
        } finally {
            database?.close();
            vi.unstubAllGlobals();
        }
    });

    it('refuses valid archive bytes when the existing same-owner original is corrupt', async () => {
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
        vi.resetModules();
        const { restoreProjectOriginalMedia } = await vi.importActual<
            typeof import('#/modules/Collaboration/useCases')
        >('#/modules/Collaboration/useCases');
        const bytes = new Uint8Array([1, 2, 3, 4]);
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
        const hash = `sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
        const data = {
            version: 2,
            meta: {
                projectId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                name: 'Imported original',
                createdAt: 1,
                updatedAt: 1,
                keyRoot: 0,
                scaleName: 'Major',
                tuning: { name: '12-TET', frequencies: [] },
            },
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
            originalMedia: {
                format: 'sourdaw-original-media-v1',
                assets: [{ hash, bytes: btoa(String.fromCharCode(...bytes)) }],
                unavailable: [],
            },
        };
        await restoreProjectOriginalMedia(data.meta.projectId, new Map([[hash, bytes]]), () => true);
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
            const snapshot = async () => {
                const stores = Array.from(database.objectStoreNames);
                const readTransaction = database.transaction(stores, 'readonly');
                const requests = stores.map(
                    (name) =>
                        new Promise<unknown[]>((resolve, reject) => {
                            const read = readTransaction.objectStore(name).getAll();
                            read.onsuccess = () => resolve(read.result);
                            read.onerror = () => reject(read.error ?? new Error('IndexedDB read failed'));
                        })
                );
                const complete = new Promise<void>((resolve, reject) => {
                    readTransaction.oncomplete = () => resolve();
                    readTransaction.onabort = () =>
                        reject(readTransaction.error ?? new Error('IndexedDB transaction failed'));
                });
                const values = await Promise.all(requests);
                await complete;
                return JSON.stringify(values);
            };
            const before = await snapshot();
            const openProject = {
                ...openSong(false),
                projectId: data.meta.projectId,
                name: 'Open same-ID project',
                createdAt: 42,
            };
            mocks.projectStoreValue.value = openProject;
            mocks.pickFiles.mockResolvedValue([makeFile(JSON.stringify(data))]);
            originalMedia.restore.mockImplementationOnce(restoreProjectOriginalMedia);
            await expect(pickAndImportProjectFile()).resolves.toBe(false);
            expect(originalMedia.restore).toHaveBeenCalledExactlyOnceWith(
                data.meta.projectId,
                new Map([[hash, bytes]]),
                expect.any(Function)
            );
            expect(mocks.projectStoreValue.value).toBe(openProject);
            expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
            expect(originalMedia.activate).not.toHaveBeenCalled();
            expect(await snapshot()).toBe(before);
            const read = database.transaction('assets', 'readonly').objectStore('assets').get(hash);
            const record = await new Promise<{ blob: Blob }>((resolve, reject) => {
                read.onsuccess = () => resolve(read.result);
                read.onerror = () => reject(read.error ?? new Error('IndexedDB read failed'));
            });
            expect(Array.from(new Uint8Array(await record.blob.arrayBuffer()))).toEqual([1, 2, 3, 5]);
        } finally {
            database.close();
            vi.unstubAllGlobals();
        }
    });

    it.each(['missing', 'extra'] as const)(
        'refuses an archive with %s originals before restoring or replacing the open project',
        async (mismatch) => {
            const bytes = new Uint8Array([1, 2, 3, 4]);
            const hash = `sha256:${'1'.repeat(64)}`;
            const data = {
                version: 2,
                meta: {
                    projectId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                    name: 'Imported original',
                    createdAt: 1,
                    updatedAt: 1,
                    keyRoot: 0,
                    scaleName: 'Major',
                    tuning: { name: '12-TET', frequencies: [] },
                },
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
                originalMedia: {
                    format: 'sourdaw-original-media-v1',
                    assets: [{ hash, bytes: btoa(String.fromCharCode(...bytes)) }],
                    unavailable: [],
                },
            };
            if (mismatch === 'missing') {
                data.originalMedia.assets = [];
            } else {
                data.originalMedia.assets = [
                    ...data.originalMedia.assets,
                    { hash: `sha256:${'2'.repeat(64)}`, bytes: btoa('extra original') },
                ];
            }
            const openProject = { ...openSong(false), name: 'Open project', createdAt: 42 };
            mocks.projectStoreValue.value = openProject;
            mocks.pickFiles.mockResolvedValue([makeFile(JSON.stringify(data))]);
            mocks.applyImportedProjectData.mockResolvedValue(true);

            await expect(pickAndImportProjectFile()).resolves.toBe(false);

            expect(originalMedia.restore).not.toHaveBeenCalled();
            expect(originalMedia.activate).not.toHaveBeenCalled();
            expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
            expect(mocks.projectStoreValue.value).toBe(openProject);
            expect(mocks.loggerError).toHaveBeenCalledWith(
                expect.objectContaining({
                    cause: expect.objectContaining({
                        message: 'Project archive originals differ from its clip references',
                    }),
                })
            );
        }
    );

    it('notifies the user and returns false when the decoded data is rejected as unhydratable', async () => {
        mocks.pickFiles.mockResolvedValue([makeFile('{"version":1}')]);
        mocks.applyImportedProjectData.mockResolvedValue(false);

        await expect(pickAndImportProjectFile()).resolves.toBe(false);

        expect(mocks.notifyUser).toHaveBeenCalledWith('Invalid project file format', 'error');
        expect(mocks.loggerError).not.toHaveBeenCalled();
    });

    /**
     * `applyImportedProjectData` returns false for "unusable file", for
     * "superseded", and for "the open destroyed the session and then failed".
     * Only the first is the file's fault. Telling the user their file is
     * malformed after the third sends them back to the picker to try again
     * while their session is already gone, and buries the real message.
     */
    it('does not blame the file when the open destroyed the session', async () => {
        mocks.pickFiles.mockResolvedValue([makeFile(JSON.stringify({ version: 1 }))]);
        mocks.applyImportedProjectData.mockResolvedValue(false);
        projectLoadFailureStore.set({ message: 'session gone', projectName: 'Half Finished Song' });

        await expect(pickAndImportProjectFile()).resolves.toBe(false);

        expect(mocks.notifyUser).not.toHaveBeenCalledWith('Invalid project file format', 'error');
    });

    it('notifies, logs, and returns false when the file contents are not valid JSON', async () => {
        mocks.pickFiles.mockResolvedValue([makeFile('not-json{{{')]);

        await expect(pickAndImportProjectFile()).resolves.toBe(false);

        expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
        expect(mocks.notifyUser).toHaveBeenCalledWith('Failed to read project file', 'error');
        expect(mocks.loggerError).toHaveBeenCalledWith(
            expect.objectContaining({ message: 'Import error', cause: expect.any(SyntaxError) })
        );
    });

    it('notifies and logs when reading the file text rejects', async () => {
        const file = makeFile('irrelevant');
        const readFailure = new Error('disk read failed');
        vi.spyOn(file, 'text').mockRejectedValue(readFailure);
        mocks.pickFiles.mockResolvedValue([file]);

        await expect(pickAndImportProjectFile()).resolves.toBe(false);

        expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
        expect(mocks.notifyUser).toHaveBeenCalledWith('Failed to read project file', 'error');
        expect(mocks.loggerError).toHaveBeenCalledWith(expect.objectContaining({ cause: readFailure }));
    });

    it('pre-saves a dirty open project before replacing it with the import', async () => {
        const projectJson = { version: 1, meta: { name: 'Imported Song' } };
        mocks.pickFiles.mockResolvedValue([makeFile(JSON.stringify(projectJson))]);
        mocks.applyImportedProjectData.mockResolvedValue(true);
        mocks.projectStoreValue.value = openSong(true);

        let resolveSave: ((value: boolean) => void) | undefined;
        mocks.saveProject.mockImplementation(
            () =>
                new Promise<boolean>((resolve) => {
                    resolveSave = (value) => {
                        // A fully successful save is what clears the dirty flag.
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

    // A save can resolve while the project is still dirty — a plugin state
    // capture rejected before commit warns and keeps that edit uncaptured.
    // Importing over the project would lose the edit exactly as a failed save
    // would, so the import waits for the user's choice and Cancel aborts it.
    it('aborts the import when the user cancels after a pre-save that leaves the project dirty', async () => {
        const projectJson = { version: 1, meta: { name: 'Imported Song' } };
        mocks.pickFiles.mockResolvedValue([makeFile(JSON.stringify(projectJson))]);
        mocks.projectStoreValue.value = openSong(true);
        mocks.saveProject.mockResolvedValue(true);

        await expect(pickAndImportProjectFile()).resolves.toBe(false);

        expect(mocks.saveProject).toHaveBeenCalledOnce();
        expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
        expect(mocks.runProjectLoadTransaction).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('aborts the import when the user cancels after the pre-save of the dirty open project fails', async () => {
        const projectJson = { version: 1, meta: { name: 'Imported Song' } };
        mocks.pickFiles.mockResolvedValue([makeFile(JSON.stringify(projectJson))]);
        mocks.projectStoreValue.value = openSong(true);
        mocks.saveProject.mockResolvedValue(false);

        await expect(pickAndImportProjectFile()).resolves.toBe(false);

        expect(mocks.saveProject).toHaveBeenCalledOnce();
        expect(mocks.confirmUser).toHaveBeenCalledOnce();
        expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
        expect(mocks.runProjectLoadTransaction).not.toHaveBeenCalled();
    });

    // A project that cannot be saved must not trap the user: Don't Save
    // imports over it as a discard, so nothing saves the outgoing project again.
    it("imports as a discard when the user chose Don't Save after the pre-save failed", async () => {
        const projectJson = { version: 1, meta: { name: 'Imported Song' } };
        mocks.pickFiles.mockResolvedValue([makeFile(JSON.stringify(projectJson))]);
        mocks.applyImportedProjectData.mockResolvedValue(true);
        mocks.projectStoreValue.value = openSong(true);
        mocks.saveProject.mockResolvedValue(false);
        mocks.confirmUser.mockResolvedValue(true);

        await expect(pickAndImportProjectFile()).resolves.toBe(true);

        expect(mocks.applyImportedProjectData).toHaveBeenCalledWith(
            expect.objectContaining({ data: projectJson, outgoingProject: 'discard' })
        );
    });

    // The mark cannot prove the last save holds the project: edits to notes,
    // automation or markers leave it off.
    it('pre-saves an open project whose mark reads clean, once and without a question', async () => {
        mocks.pickFiles.mockResolvedValue([makeFile('{"version":1}')]);
        mocks.applyImportedProjectData.mockResolvedValue(true);
        mocks.projectStoreValue.value = openSong(false);

        await expect(pickAndImportProjectFile()).resolves.toBe(true);

        expect(mocks.saveProject).toHaveBeenCalledOnce();
        expect(mocks.confirmUser).not.toHaveBeenCalled();
    });

    it('keeps a clean-marked project open when its pre-save fails and the user cancels', async () => {
        mocks.pickFiles.mockResolvedValue([makeFile('{"version":1}')]);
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
        mocks.pickFiles.mockResolvedValue([makeFile('{"version":1}')]);
        mocks.applyImportedProjectData.mockResolvedValue(true);
        mocks.projectStoreValue.value = { ...openSong(false), ...flags };

        await expect(pickAndImportProjectFile()).resolves.toBe(true);

        expect(mocks.saveProject).not.toHaveBeenCalled();
    });

    it('imports without a save after a failed load whose mark reads clean', async () => {
        mocks.pickFiles.mockResolvedValue([makeFile('{"version":1}')]);
        mocks.applyImportedProjectData.mockResolvedValue(true);
        mocks.projectStoreValue.value = openSong(false);
        projectLoadFailureStore.set({ message: 'The project failed to open.', projectName: 'Open Song' });

        await expect(pickAndImportProjectFile()).resolves.toBe(true);

        expect(mocks.saveProject).not.toHaveBeenCalled();
    });

    it('still pre-saves after a failed load whose mark is on, and stays when the save fails', async () => {
        mocks.pickFiles.mockResolvedValue([makeFile('{"version":1}')]);
        mocks.projectStoreValue.value = openSong(true);
        mocks.saveProject.mockResolvedValue(false);
        projectLoadFailureStore.set({ message: 'The project failed to open.', projectName: 'Open Song' });

        await expect(pickAndImportProjectFile()).resolves.toBe(false);

        expect(mocks.saveProject).toHaveBeenCalledOnce();
        expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
    });

    // Choosing the open project's Recent entry while the import is pending
    // withdraws it, so the session stays in the project the user chose last.
    describe('when the open project is chosen while the import is pending', () => {
        it('does not start the import once its pre-save finishes', async () => {
            mocks.pickFiles.mockResolvedValue([makeFile('{"version":1}')]);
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
            const read = Promise.withResolvers<string>();
            const file = makeFile('');
            vi.spyOn(file, 'text').mockReturnValue(read.promise);
            mocks.pickFiles.mockResolvedValue([file]);

            const importOperation = pickAndImportProjectFile();
            await vi.waitFor(() => expect(file.text).toHaveBeenCalledOnce());
            pendingProjectReplacements.withdraw();
            read.resolve('{"version":1}');

            await expect(importOperation).resolves.toBe(false);
            expect(mocks.applyImportedProjectData).not.toHaveBeenCalled();
            expect(mocks.notifyUser).not.toHaveBeenCalled();
        });

        it('hands the replacement a check that the choice turns false, and does not blame the file', async () => {
            mocks.pickFiles.mockResolvedValue([makeFile('{"version":1}')]);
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
});
