import { change, clone, init, save } from '@automerge/automerge';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createCrdtDoc,
    DOC_PREFIX_ROOT,
    exportSdawFile,
    packageRootDocument,
    replaceCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';

import { CURRENT_PROJECT_VERSION } from '../../../models/ProjectData';
import { isProjectVersionTooNewError } from '../../../models/ProjectVersionError';
import { projectDirectory, type ProjectDirectoryHandle } from '../../../repositories/project/projectDirectory';
import { isNewerProjectVersionError } from '../helpers/isNewerProjectVersionError';
import { prepareProjectDirectoryRead } from '../projectDirectoryRead';

const directoryMocks = vi.hoisted(() => ({
    openProjectDirectory: vi.fn(),
}));

const crdtMocks = vi.hoisted(() => ({
    prepareExternalProjectDocument: vi.fn(),
}));

vi.mock('../../../repositories/project/projectDirectoryBinding', () => ({
    projectDirectoryBinding: {
        openProjectDirectory: directoryMocks.openProjectDirectory,
    },
}));

vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>();
    crdtMocks.prepareExternalProjectDocument.mockImplementation(actual.prepareExternalProjectDocument);
    return {
        ...actual,
        prepareExternalProjectDocument: crdtMocks.prepareExternalProjectDocument,
    };
});

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getAudioContext: () => ({
        createBuffer: vi.fn(),
    }),
}));

class MemoryDirectory implements ProjectDirectoryHandle {
    readonly files = new Map<string, Uint8Array>();
    readonly directories = new Map<string, MemoryDirectory>();

    async getFileHandle(name: string, options?: { create?: boolean }) {
        if (!this.files.has(name)) {
            if (!options?.create) {
                throw new DOMException('Missing file', 'NotFoundError');
            }
            this.files.set(name, new Uint8Array());
        }
        return {
            getFile: async () => {
                const snapshot = Uint8Array.from(this.files.get(name) ?? []);
                return {
                    size: snapshot.byteLength,
                    arrayBuffer: async () => snapshot.buffer,
                    slice: (start: number, end: number) => ({
                        arrayBuffer: async () => snapshot.slice(start, end).buffer,
                    }),
                };
            },
            createWritable: async () => {
                const pending: Uint8Array[] = [];
                let length = 0;
                return {
                    write: async (bytes: Uint8Array) => {
                        pending.push(Uint8Array.from(bytes));
                        length += bytes.byteLength;
                    },
                    close: async () => {
                        const result = new Uint8Array(length);
                        let offset = 0;
                        for (const chunk of pending) {
                            result.set(chunk, offset);
                            offset += chunk.byteLength;
                        }
                        this.files.set(name, result);
                    },
                    abort: async () => {
                        pending.length = 0;
                    },
                };
            },
        };
    }

    async removeEntry(name: string): Promise<void> {
        if (!this.files.delete(name)) {
            throw new DOMException('Missing file', 'NotFoundError');
        }
    }

    async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<MemoryDirectory> {
        const existing = this.directories.get(name);
        if (existing) {
            return existing;
        }
        if (!options?.create) {
            throw new DOMException('Missing directory', 'NotFoundError');
        }
        const directory = new MemoryDirectory();
        this.directories.set(name, directory);
        return directory;
    }
}

const PROJECT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function makeValidSnapshot(version = CURRENT_PROJECT_VERSION): string {
    return JSON.stringify({
        version,
        meta: {
            projectId: PROJECT_ID,
            name: 'Folder Song',
            createdAt: 1,
            updatedAt: 1,
            keyRoot: 0,
            scaleName: 'Major',
            tuning: { name: '12-TET', frequencies: [] },
        },
        arrangement: { tracks: [] },
    });
}

function makeSdawDocument(rootVersion: number): Uint8Array {
    const doc = change(init<Record<string, unknown>>(), (draft) => {
        draft.version = rootVersion;
        draft.projectMeta = { projectId: PROJECT_ID };
    });
    return packageRootDocument(save(doc)).sdaw;
}

function readBlobBytes(blob: Blob): Promise<Uint8Array> {
    if (typeof blob.arrayBuffer === 'function') {
        return blob.arrayBuffer().then((buffer) => new Uint8Array(buffer));
    }
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            if (reader.result instanceof ArrayBuffer) {
                resolve(new Uint8Array(reader.result));
                return;
            }
            reject(new TypeError('Expected binary .sdaw bytes'));
        };
        reader.onerror = () => reject(reader.error ?? new Error('Failed to read .sdaw blob'));
        reader.readAsArrayBuffer(blob);
    });
}

async function makeSdawDocumentWithBranches(rootVersion: number): Promise<Uint8Array> {
    const doc = change(init<Record<string, unknown>>(), (draft) => {
        draft.version = rootVersion;
        draft.projectMeta = { projectId: PROJECT_ID };
    });
    resetCrdtProjectAuthority('Folder Song');
    replaceCrdtDoc({ id: DOC_PREFIX_ROOT, doc: clone(doc) });
    createCrdtDoc('branch_main', clone(doc));
    createCrdtDoc('branch_dub', clone(doc));
    const bytes = await readBlobBytes(exportSdawFile());
    resetCrdtProjectAuthority('Folder Song');
    return bytes;
}

describe('prepareProjectDirectoryRead newer version refusal', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('rejects a directory snapshot with a higher version with ProjectVersionTooNewError', async () => {
        const directory = new MemoryDirectory();
        await projectDirectory.write({
            directory,
            projectId: PROJECT_ID,
            document: makeSdawDocument(CURRENT_PROJECT_VERSION),
            snapshot: JSON.stringify({ version: CURRENT_PROJECT_VERSION + 1, futureLayout: true }),
            media: new Map(),
            unavailableOriginals: [],
            pcm: new Map(),
            isCurrent: () => true,
        });
        directoryMocks.openProjectDirectory.mockResolvedValueOnce(directory);

        let thrown: unknown;
        try {
            await prepareProjectDirectoryRead(
                { projectId: PROJECT_ID, recentKey: 'recent:1', root: {} as FileSystemDirectoryHandle },
                () => true
            );
        } catch (error) {
            thrown = error;
        }

        expect(isProjectVersionTooNewError(thrown)).toBe(true);
        expect(isNewerProjectVersionError(thrown)).toBe(true);
    });

    it('rejects an older .sdaw shell in a directory when root.version exceeds CURRENT_PROJECT_VERSION', async () => {
        const directory = new MemoryDirectory();
        await projectDirectory.write({
            directory,
            projectId: PROJECT_ID,
            document: makeSdawDocument(CURRENT_PROJECT_VERSION + 1),
            snapshot: makeValidSnapshot(CURRENT_PROJECT_VERSION),
            media: new Map(),
            unavailableOriginals: [],
            pcm: new Map(),
            isCurrent: () => true,
        });
        directoryMocks.openProjectDirectory.mockResolvedValueOnce(directory);

        let thrown: unknown;
        try {
            await prepareProjectDirectoryRead(
                { projectId: PROJECT_ID, recentKey: 'recent:1', root: {} as FileSystemDirectoryHandle },
                () => true
            );
        } catch (error) {
            thrown = error;
        }

        expect(isNewerProjectVersionError(thrown)).toBe(true);
    });

    it('forwards parsed branches to prepareExternalProjectDocument and omits branchState when absent', async () => {
        const branchState = {
            activeBranchId: 'dub',
            branches: [
                {
                    branchId: 'main',
                    name: 'Main',
                    rootDocId: 'branch_main',
                    sourceBranchId: null,
                    createdAt: 1,
                    createdFromHeads: [],
                    note: '',
                },
                {
                    branchId: 'dub',
                    name: 'Dub',
                    rootDocId: 'branch_dub',
                    sourceBranchId: 'main',
                    createdAt: 2,
                    createdFromHeads: [],
                    note: '',
                },
            ],
        };
        const withBranches = new MemoryDirectory();
        await projectDirectory.write({
            directory: withBranches,
            projectId: PROJECT_ID,
            document: await makeSdawDocumentWithBranches(CURRENT_PROJECT_VERSION),
            snapshot: makeValidSnapshot(CURRENT_PROJECT_VERSION),
            branches: JSON.stringify(branchState),
            media: new Map(),
            unavailableOriginals: [],
            pcm: new Map(),
            isCurrent: () => true,
        });
        directoryMocks.openProjectDirectory.mockResolvedValueOnce(withBranches);

        await prepareProjectDirectoryRead(
            { projectId: PROJECT_ID, recentKey: 'recent:1', root: {} as FileSystemDirectoryHandle },
            () => true
        );
        expect(crdtMocks.prepareExternalProjectDocument).toHaveBeenLastCalledWith(expect.any(Uint8Array), PROJECT_ID, {
            maxSupportedDocumentVersion: CURRENT_PROJECT_VERSION,
            branchState,
        });

        const withoutBranches = new MemoryDirectory();
        await projectDirectory.write({
            directory: withoutBranches,
            projectId: PROJECT_ID,
            document: makeSdawDocument(CURRENT_PROJECT_VERSION),
            snapshot: makeValidSnapshot(CURRENT_PROJECT_VERSION),
            media: new Map(),
            unavailableOriginals: [],
            pcm: new Map(),
            isCurrent: () => true,
        });
        directoryMocks.openProjectDirectory.mockResolvedValueOnce(withoutBranches);

        await prepareProjectDirectoryRead(
            { projectId: PROJECT_ID, recentKey: 'recent:1', root: {} as FileSystemDirectoryHandle },
            () => true
        );
        expect(crdtMocks.prepareExternalProjectDocument).toHaveBeenLastCalledWith(expect.any(Uint8Array), PROJECT_ID, {
            maxSupportedDocumentVersion: CURRENT_PROJECT_VERSION,
        });
    });

    it('rejects invalid branches JSON before preparing the external document', async () => {
        const directory = new MemoryDirectory();
        await projectDirectory.write({
            directory,
            projectId: PROJECT_ID,
            document: makeSdawDocument(CURRENT_PROJECT_VERSION),
            snapshot: makeValidSnapshot(CURRENT_PROJECT_VERSION),
            branches: '{not-valid-json',
            media: new Map(),
            unavailableOriginals: [],
            pcm: new Map(),
            isCurrent: () => true,
        });
        directoryMocks.openProjectDirectory.mockResolvedValueOnce(directory);

        await expect(
            prepareProjectDirectoryRead(
                { projectId: PROJECT_ID, recentKey: 'recent:1', root: {} as FileSystemDirectoryHandle },
                () => true
            )
        ).rejects.toThrow('Project directory branch list is invalid');
        expect(crdtMocks.prepareExternalProjectDocument).not.toHaveBeenCalled();
    });
});
