import { change, init, save } from '@automerge/automerge';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { packageRootDocument } from '#/modules/CrdtDocument/useCases';

import { CURRENT_PROJECT_VERSION } from '../../../models/ProjectData';
import { isProjectVersionTooNewError } from '../../../models/ProjectVersionError';
import { projectDirectory, type ProjectDirectoryHandle } from '../../../repositories/project/projectDirectory';
import { isNewerProjectVersionError } from '../helpers/isNewerProjectVersionError';
import { prepareProjectDirectoryRead } from '../projectDirectoryRead';

const directoryMocks = vi.hoisted(() => ({
    openProjectDirectory: vi.fn(),
}));

vi.mock('../../../repositories/project/projectDirectoryBinding', () => ({
    projectDirectoryBinding: {
        openProjectDirectory: directoryMocks.openProjectDirectory,
    },
}));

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
});
