import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import {
    acquireCheckpointAudioRetention,
    ensureCachedAudioBuffersDurable,
    releaseCheckpointAudioRetention,
} from '#/modules/AudioEngine/useCases';
import {
    captureCheckpointRoot,
    inspectCheckpointRootMedia,
    packageRootDocument,
    settlePendingProjectWritesAndCaptureRevision,
} from '#/modules/CrdtDocument/useCases';
import { getTransportState } from '#/modules/Transport/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { projectDirectoryBinding } from '../../../repositories/project/projectDirectoryBinding';
import { openProjectBackupsDatabase } from '../../../repositories/projectBackups/openProjectBackupsDatabase';
import { projectLoadFailureStore } from '../../../stores/projectLoadFailureStore';
import { defaultProjectStoreState, projectStore } from '../../../stores/projectStore';
import { createProjectBackup } from '../createProjectBackup';
import { listProjectBackups } from '../listProjectBackups';
import { readProjectBackup } from '../readProjectBackup';
import { releaseProjectBackupPin } from '../releaseProjectBackupPin';

const mocks = vi.hoisted(() => ({
    transportState: { isPlaying: false, isRecording: false } as { isPlaying: boolean; isRecording: boolean } | null,
    currentRevision: 'rev-1',
    rootBytesByRevision: new Map<string, Uint8Array>(),
    audioBufferIds: ['buf-1', 'buf-2'] as string[],
    durabilityRelease: vi.fn(),
    ownershipCounter: 0,
    acquireRetention: vi.fn(),
    ensureDurable: vi.fn(),
    releaseRetention: vi.fn(),
    notifyUser: vi.fn(),
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: mocks.notifyUser,
}));
vi.mock('#/infra/storage/withProjectAudioStorageLock', () => ({
    withProjectAudioStorageLock: vi.fn(async <T>(operation: (scope: object) => Promise<T>) => operation({})),
}));
vi.mock('#/modules/Transport/useCases', () => ({
    getTransportState: vi.fn(() => mocks.transportState),
}));
vi.mock('#/modules/CrdtDocument/useCases', () => ({
    settlePendingProjectWritesAndCaptureRevision: vi.fn(() => mocks.currentRevision),
    captureCheckpointRoot: vi.fn(async () => {
        const bytes = mocks.rootBytesByRevision.get(mocks.currentRevision) ?? new Uint8Array([1, 2, 3, 4]);
        return { rootBytes: bytes, projectRevision: mocks.currentRevision };
    }),
    inspectCheckpointRootMedia: vi.fn(async () => ({ audioBufferIds: [...mocks.audioBufferIds] })),
    packageRootDocument: vi.fn((bytes: Uint8Array) => {
        const sdaw = new Uint8Array(bytes.byteLength + 2);
        sdaw.set([0x53, 0x44], 0);
        sdaw.set(bytes, 2);
        return { projectMeta: { name: 'Demo' }, sdaw };
    }),
}));
vi.mock('#/modules/AudioEngine/useCases', () => ({
    ensureCachedAudioBuffersDurable: mocks.ensureDurable,
    acquireCheckpointAudioRetention: mocks.acquireRetention,
    releaseCheckpointAudioRetention: mocks.releaseRetention,
}));

class InMemoryWritableFileStream
    extends WritableStream<FileSystemWriteChunkType>
    implements FileSystemWritableFileStream
{
    constructor(onCommit: (bytes: Uint8Array<ArrayBuffer>) => void) {
        const chunks: Uint8Array[] = [];
        super({
            write(chunk) {
                if (chunk instanceof Uint8Array) {
                    chunks.push(new Uint8Array(chunk));
                } else if (chunk instanceof ArrayBuffer) {
                    chunks.push(new Uint8Array(chunk));
                }
            },
            close() {
                const total = chunks.reduce((sum, part) => sum + part.byteLength, 0);
                const merged = new Uint8Array(total);
                let offset = 0;
                for (const part of chunks) {
                    merged.set(part, offset);
                    offset += part.byteLength;
                }
                onCommit(merged);
            },
        });
    }

    async write(data: FileSystemWriteChunkType): Promise<void> {
        const writer = this.getWriter();
        try {
            await writer.write(data);
        } finally {
            writer.releaseLock();
        }
    }

    async seek(_position: number): Promise<void> {}

    async truncate(_size: number): Promise<void> {}
}

class InMemoryBackupFile {
    readonly kind = 'file' as const;
    private data: Uint8Array<ArrayBuffer> = new Uint8Array(0);

    constructor(readonly name: string) {}

    async getFile(): Promise<File> {
        return new File([new Uint8Array(this.data)], this.name);
    }

    async createWritable(): Promise<FileSystemWritableFileStream> {
        return new InMemoryWritableFileStream((next) => {
            this.data = next;
        });
    }
}

class InMemoryBackupDirectory {
    readonly kind = 'directory' as const;
    readonly dirs = new Map<string, InMemoryBackupDirectory>();
    readonly files = new Map<string, InMemoryBackupFile>();
    permission: PermissionState = 'granted';
    requestPermission = vi.fn(async () => this.permission);

    constructor(readonly name: string) {}

    asDirectoryHandle(): FileSystemDirectoryHandle {
        return this as unknown as FileSystemDirectoryHandle;
    }

    async getDirectoryHandle(name: string, options?: FileSystemGetDirectoryOptions): Promise<InMemoryBackupDirectory> {
        const existing = this.dirs.get(name);
        if (existing) {
            return existing;
        }
        if (!options?.create) {
            throw new DOMException('Missing directory', 'NotFoundError');
        }
        const created = new InMemoryBackupDirectory(name);
        this.dirs.set(name, created);
        return created;
    }

    async getFileHandle(name: string, options?: FileSystemGetFileOptions): Promise<InMemoryBackupFile> {
        const existing = this.files.get(name);
        if (existing) {
            return existing;
        }
        if (!options?.create) {
            throw new DOMException('Missing file', 'NotFoundError');
        }
        const created = new InMemoryBackupFile(name);
        this.files.set(name, created);
        return created;
    }

    async removeEntry(name: string): Promise<void> {
        if (!this.files.delete(name) && !this.dirs.delete(name)) {
            throw new DOMException('Missing entry', 'NotFoundError');
        }
    }

    queryPermission(): Promise<PermissionState> {
        return Promise.resolve(this.permission);
    }
}

describe('createProjectBackup', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubGlobal('indexedDB', new IDBFactory());
        mocks.transportState = { isPlaying: false, isRecording: false };
        mocks.currentRevision = 'rev-1';
        mocks.rootBytesByRevision.clear();
        mocks.rootBytesByRevision.set('rev-1', new Uint8Array([1, 2, 3, 4]));
        mocks.audioBufferIds = ['buf-1', 'buf-2'];
        mocks.ownershipCounter = 0;

        mocks.durabilityRelease.mockReset();
        mocks.ensureDurable.mockImplementation(async () => ({
            status: 'durable' as const,
            isCurrent: () => true,
            release: mocks.durabilityRelease,
        }));
        mocks.acquireRetention.mockImplementation(async () => {
            mocks.ownershipCounter += 1;
            return { status: 'retained' as const, ownershipToken: `token-${mocks.ownershipCounter}` };
        });
        mocks.releaseRetention.mockResolvedValue(true);

        vi.spyOn(projectDirectoryBinding, 'loadProjectDirectoryRoot').mockResolvedValue(null);

        projectLoadFailureStore.set(null);
        projectStore.set({
            ...defaultProjectStoreState,
            projectId: 'project-1',
            name: 'Backup Song',
            dirty: false,
            loading: false,
            initialized: true,
        });
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        projectLoadFailureStore.set(null);
        projectStore.set(defaultProjectStoreState);
    });

    it('creates a backup when revision changes and skips when unchanged regardless of dirty flag', async () => {
        const first = await createProjectBackup({ now: () => 1_700_000_000_000 });
        expect(first.status).toBe('created');
        if (first.status !== 'created') {
            throw new Error('Expected created backup');
        }
        expect(first.backup.projectRevision).toBe('rev-1');
        expect(first.backup.createdAt).toBe(1_700_000_000_000);
        expect(first.backup.storageLocation).toBe('browser');
        expect(packageRootDocument).not.toHaveBeenCalled();

        // Even with dirty: true, identical revision must be skipped.
        projectStore.set({ ...projectStore.value!, dirty: true });
        expect(await createProjectBackup({ now: () => 1_700_000_060_000 })).toEqual({
            status: 'skipped',
            reason: 'unchanged',
        });

        // Even with dirty: false, a new revision must create a new backup.
        projectStore.set({ ...projectStore.value!, dirty: false });
        mocks.currentRevision = 'rev-2';
        mocks.rootBytesByRevision.set('rev-2', new Uint8Array([5, 6, 7, 8]));
        const second = await createProjectBackup({ now: () => 1_700_000_120_000 });
        expect(second.status).toBe('created');

        const backups = await listProjectBackups('project-1');
        expect(backups).toHaveLength(2);
        expect(backups[0]?.projectRevision).toBe('rev-2');
        expect(backups[1]?.projectRevision).toBe('rev-1');
    });

    it('retains maxCount backups, prunes the oldest, and releases its checkpoint audio retention', async () => {
        let clock = 1_700_000_000_000;
        const createdIds: Array<{ backupId: string; token: string }> = [];

        for (let i = 1; i <= 11; i++) {
            const revision = `rev-${i}`;
            mocks.currentRevision = revision;
            mocks.rootBytesByRevision.set(revision, new Uint8Array([i, i + 1, i + 2]));
            clock += 60_000;
            const result = await createProjectBackup({ maxCount: 10, now: () => clock });
            expect(result.status).toBe('created');
            if (result.status !== 'created') {
                throw new Error(`Expected backup ${i} to succeed`);
            }
            createdIds.push({ backupId: result.backup.backupId, token: result.backup.audioOwnershipToken });
        }

        const remaining = await listProjectBackups('project-1');
        expect(remaining).toHaveLength(10);
        expect(remaining.some((b) => b.backupId === createdIds[0]!.backupId)).toBe(false);
        expect(remaining[0]?.backupId).toBe(createdIds[10]!.backupId);
        expect(remaining[9]?.backupId).toBe(createdIds[1]!.backupId);

        expect(releaseCheckpointAudioRetention).toHaveBeenCalledTimes(1);
        expect(releaseCheckpointAudioRetention).toHaveBeenCalledWith({
            checkpointId: createdIds[0]!.backupId,
            projectOwnerId: 'project-1',
            ownershipToken: createdIds[0]!.token,
        });
    });

    it('skips when load failed, loading/migration pending, or recording; succeeds during playback', async () => {
        projectLoadFailureStore.set({ message: 'Failed to load', projectName: 'Backup Song' });
        expect(await createProjectBackup()).toEqual({ status: 'skipped', reason: 'load-failed' });
        projectLoadFailureStore.set(null);

        projectStore.set({ ...projectStore.value!, identityMigrationPending: true });
        expect(await createProjectBackup()).toEqual({ status: 'skipped', reason: 'loading' });

        projectStore.set({ ...projectStore.value!, identityMigrationPending: false, initialized: false });
        expect(await createProjectBackup()).toEqual({ status: 'skipped', reason: 'loading' });
        projectStore.set({ ...projectStore.value!, initialized: true });

        mocks.transportState = { isPlaying: true, isRecording: true };
        expect(await createProjectBackup()).toEqual({ status: 'skipped', reason: 'recording' });
        expect(captureCheckpointRoot).not.toHaveBeenCalled();

        mocks.transportState = { isPlaying: true, isRecording: false };
        const result = await createProjectBackup({ now: () => 1_700_000_000_000 });
        expect(result.status).toBe('created');
        expect(getTransportState).toHaveBeenCalled();
    });

    it('acquires durability and retention with exact audioBufferIds and releases the receipt', async () => {
        mocks.audioBufferIds = ['clip-audio-9', 'freeze-audio-3'];
        const result = await createProjectBackup({ now: () => 1_700_000_000_000 });
        expect(result.status).toBe('created');

        expect(ensureCachedAudioBuffersDurable).toHaveBeenCalledWith(['clip-audio-9', 'freeze-audio-3']);
        expect(acquireCheckpointAudioRetention).toHaveBeenCalledWith({
            checkpointId: result.status === 'created' ? result.backup.backupId : '',
            projectOwnerId: 'project-1',
            durabilityReceipt: expect.objectContaining({ status: 'durable' }),
            scope: expect.any(Object),
        });
        expect(mocks.durabilityRelease).toHaveBeenCalledTimes(1);
    });

    it('fails cleanly when audio durability cannot be secured', async () => {
        mocks.ensureDurable.mockResolvedValueOnce({ status: 'failed', failedIds: ['buf-missing'] });

        const result = await createProjectBackup({ now: () => 1_700_000_000_000 });

        expect(result).toEqual({
            status: 'failed',
            reason: 'audio-durability-failed',
            message: expect.stringContaining('buf-missing'),
        });
        expect(notifyUser).toHaveBeenCalledWith(
            'Automatic backup failed — project audio could not be secured.',
            'error'
        );
        expect(acquireCheckpointAudioRetention).not.toHaveBeenCalled();
        expect(await listProjectBackups('project-1')).toHaveLength(0);
    });

    it('cleans up, releases retention, notifies user, and skips pruning on corrupt read-back bytes', async () => {
        const baseline = await createProjectBackup({ maxCount: 1, now: () => 1_700_000_000_000 });
        expect(baseline.status).toBe('created');
        vi.mocked(releaseCheckpointAudioRetention).mockClear();

        mocks.currentRevision = 'rev-2';
        mocks.rootBytesByRevision.set('rev-2', new Uint8Array([9, 8, 7, 6]));

        const originalGet = IDBObjectStore.prototype.get;
        vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, key) {
            const request = originalGet.call(this, key);
            request.addEventListener('success', () => {
                const value = request.result as Record<string, unknown> | undefined;
                if (value && value.projectRevision === 'rev-2') {
                    value.rootBytes = new Uint8Array([0, 0, 0, 0]);
                }
            });
            return request;
        });

        const failed = await createProjectBackup({ maxCount: 1, now: () => 1_700_000_060_000 });
        expect(failed.status).toBe('failed');
        if (failed.status !== 'failed') {
            throw new Error('Expected failure');
        }
        expect(failed.reason).toBe('verification-failed');
        expect(notifyUser).toHaveBeenCalledWith('Automatic backup failed — the backup could not be verified.', 'error');

        const backups = await listProjectBackups('project-1');
        expect(backups).toHaveLength(1);
        expect(backups[0]?.projectRevision).toBe('rev-1');
        expect(releaseCheckpointAudioRetention).toHaveBeenCalledTimes(1);
        expect(releaseCheckpointAudioRetention).toHaveBeenCalledWith({
            checkpointId: expect.any(String),
            projectOwnerId: 'project-1',
            ownershipToken: 'token-2',
        });
    });

    it('cleans up, releases retention, notifies user, and skips pruning when inspect fails on read-back', async () => {
        const baseline = await createProjectBackup({ maxCount: 1, now: () => 1_700_000_000_000 });
        expect(baseline.status).toBe('created');
        vi.mocked(releaseCheckpointAudioRetention).mockClear();

        mocks.currentRevision = 'rev-2';
        mocks.rootBytesByRevision.set('rev-2', new Uint8Array([4, 4, 4, 4]));
        vi.mocked(inspectCheckpointRootMedia)
            .mockResolvedValueOnce({ audioBufferIds: ['buf-1'] })
            .mockRejectedValueOnce(new Error('Corrupt automerge document'));

        const failed = await createProjectBackup({ maxCount: 1, now: () => 1_700_000_060_000 });
        expect(failed.status).toBe('failed');
        if (failed.status !== 'failed') {
            throw new Error('Expected failure');
        }
        expect(failed.reason).toBe('verification-failed');
        expect(notifyUser).toHaveBeenCalledWith('Automatic backup failed — the backup could not be verified.', 'error');

        const backups = await listProjectBackups('project-1');
        expect(backups).toHaveLength(1);
        expect(backups[0]?.projectRevision).toBe('rev-1');
        expect(releaseCheckpointAudioRetention).toHaveBeenCalledWith({
            checkpointId: expect.any(String),
            projectOwnerId: 'project-1',
            ownershipToken: 'token-2',
        });
    });

    it('handles async IDB QuotaExceededError by rolling back without pruning existing backups', async () => {
        const baseline = await createProjectBackup({ maxCount: 1, now: () => 1_700_000_000_000 });
        expect(baseline.status).toBe('created');
        vi.mocked(releaseCheckpointAudioRetention).mockClear();

        mocks.currentRevision = 'rev-2';
        mocks.rootBytesByRevision.set('rev-2', new Uint8Array([7, 7, 7, 7]));
        vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (this: IDBObjectStore) {
            const fakeRequest = new EventTarget() as IDBRequest<IDBValidKey>;
            const transaction = this.transaction;
            queueMicrotask(() => {
                Object.defineProperty(fakeRequest, 'error', {
                    value: new DOMException('Browser storage quota exceeded', 'QuotaExceededError'),
                    writable: true,
                    configurable: true,
                });
                const errorEvent = new Event('error');
                fakeRequest.dispatchEvent(errorEvent);
                fakeRequest.onerror?.call(fakeRequest, errorEvent);
                transaction.abort();
            });
            return fakeRequest;
        });

        const asyncQuota = await createProjectBackup({ maxCount: 1, now: () => 1_700_000_060_000 });
        expect(asyncQuota.status).toBe('failed');
        if (asyncQuota.status !== 'failed') {
            throw new Error('Expected quota failure');
        }
        expect(asyncQuota.reason).toBe('quota-exceeded');
        expect(notifyUser).toHaveBeenCalledWith(
            'Automatic backup failed — storage is full. Free space to keep backups.',
            'error'
        );

        const backups = await listProjectBackups('project-1');
        expect(backups).toHaveLength(1);
        expect(backups[0]?.projectRevision).toBe('rev-1');
        expect(releaseCheckpointAudioRetention).toHaveBeenCalledWith({
            checkpointId: expect.any(String),
            projectOwnerId: 'project-1',
            ownershipToken: 'token-2',
        });
    });

    it('handles sync IDB QuotaExceededError by rolling back without pruning existing backups', async () => {
        const baseline = await createProjectBackup({ maxCount: 1, now: () => 1_700_000_000_000 });
        expect(baseline.status).toBe('created');
        vi.mocked(releaseCheckpointAudioRetention).mockClear();

        mocks.currentRevision = 'rev-2';
        mocks.rootBytesByRevision.set('rev-2', new Uint8Array([8, 8, 8, 8]));
        vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(() => {
            throw new DOMException('Storage quota exceeded', 'QuotaExceededError');
        });

        const syncQuota = await createProjectBackup({ maxCount: 1, now: () => 1_700_000_060_000 });
        expect(syncQuota.status).toBe('failed');
        if (syncQuota.status !== 'failed') {
            throw new Error('Expected quota failure');
        }
        expect(syncQuota.reason).toBe('quota-exceeded');
        expect(notifyUser).toHaveBeenCalledWith(
            'Automatic backup failed — storage is full. Free space to keep backups.',
            'error'
        );

        const backups = await listProjectBackups('project-1');
        expect(backups).toHaveLength(1);
        expect(backups[0]?.projectRevision).toBe('rev-1');
        expect(releaseCheckpointAudioRetention).toHaveBeenCalledWith({
            checkpointId: expect.any(String),
            projectOwnerId: 'project-1',
            ownershipToken: 'token-2',
        });
    });

    it('rolls back mirrored .sdaw file and retention on non-quota write failure', async () => {
        const projectDir = new InMemoryBackupDirectory('project-1');
        vi.mocked(projectDirectoryBinding.loadProjectDirectoryRoot).mockResolvedValue(projectDir.asDirectoryHandle());
        vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(() => {
            throw new Error('Unexpected IDB write failure');
        });

        const failed = await createProjectBackup({ now: () => Date.UTC(2027, 0, 15, 8, 5, 9) });

        expect(failed).toEqual({
            status: 'failed',
            reason: 'write-failed',
            message: 'Unexpected IDB write failure',
        });
        expect(notifyUser).toHaveBeenCalledWith('Automatic backup failed — could not write backup.', 'error');
        expect(projectDir.dirs.get('backups')?.files.size ?? 0).toBe(0);
        expect(releaseCheckpointAudioRetention).toHaveBeenCalledWith({
            checkpointId: expect.any(String),
            projectOwnerId: 'project-1',
            ownershipToken: 'token-1',
        });
    });

    it('mirrors .sdaw into backups/, prunes old folder files, and skips prompt grants', async () => {
        const workspaceRoot = new InMemoryBackupDirectory('SourdawWorkspace');
        const projectsDir = await workspaceRoot.getDirectoryHandle('projects', { create: true });
        const projectDir = await projectsDir.getDirectoryHandle('project-1', { create: true });
        vi.mocked(projectDirectoryBinding.loadProjectDirectoryRoot).mockResolvedValue(
            workspaceRoot.asDirectoryHandle()
        );

        // 1. Granted on workspace root: writes into projects/<projectId>/backups/.
        const createdAt = Date.UTC(2027, 0, 15, 8, 5, 9);
        const first = await createProjectBackup({ maxCount: 1, now: () => createdAt });
        expect(first.status).toBe('created');
        if (first.status !== 'created') {
            throw new Error('Expected folder backup');
        }
        expect(first.backup.storageLocation).toBe('folder');
        expect(first.backup.folderFileName).toBe(`backup-20270115-080509-${first.backup.backupId.slice(0, 8)}.sdaw`);
        expect(packageRootDocument).toHaveBeenCalledTimes(1);
        const backupsSubdir = projectDir.dirs.get('backups');
        expect(backupsSubdir?.files.has(first.backup.folderFileName!)).toBe(true);

        // 2. Second granted folder backup with maxCount: 1 prunes the first .sdaw file from backups/.
        mocks.currentRevision = 'rev-2';
        mocks.rootBytesByRevision.set('rev-2', new Uint8Array([11, 22, 33]));
        const second = await createProjectBackup({ maxCount: 1, now: () => createdAt + 60_000 });
        expect(second.status).toBe('created');
        if (second.status !== 'created') {
            throw new Error('Expected second folder backup');
        }
        expect(backupsSubdir?.files.has(first.backup.folderFileName!)).toBe(false);
        expect(backupsSubdir?.files.has(second.backup.folderFileName!)).toBe(true);
        expect(packageRootDocument).toHaveBeenCalledTimes(2);

        // 3. Prompt: falls back to 'browser' without calling requestPermission or packageRootDocument.
        workspaceRoot.permission = 'prompt';
        mocks.currentRevision = 'rev-3';
        mocks.rootBytesByRevision.set('rev-3', new Uint8Array([44, 55, 66]));

        const promptResult = await createProjectBackup({ now: () => createdAt + 120_000 });
        expect(promptResult.status).toBe('created');
        if (promptResult.status !== 'created') {
            throw new Error('Expected browser fallback backup');
        }
        expect(promptResult.backup.storageLocation).toBe('browser');
        expect(promptResult.backup.folderFileName).toBeUndefined();
        expect(workspaceRoot.requestPermission).not.toHaveBeenCalled();
        expect(packageRootDocument).toHaveBeenCalledTimes(2);
    });

    it('skips as superseded without retaining audio if recording starts during media inspection', async () => {
        vi.mocked(inspectCheckpointRootMedia).mockImplementationOnce(async () => {
            mocks.transportState = { isPlaying: true, isRecording: true };
            return { audioBufferIds: ['buf-1'] };
        });

        const result = await createProjectBackup({ now: () => 1_700_000_000_000 });

        expect(result).toEqual({ status: 'skipped', reason: 'superseded' });
        expect(ensureCachedAudioBuffersDurable).not.toHaveBeenCalled();
        expect(acquireCheckpointAudioRetention).not.toHaveBeenCalled();
    });

    it('retries queued retention release on the next createProjectBackup call when pruning release threw', async () => {
        const first = await createProjectBackup({ maxCount: 1, now: () => 1_700_000_000_000 });
        expect(first.status).toBe('created');
        if (first.status !== 'created') {
            throw new Error('Expected first backup');
        }

        mocks.releaseRetention.mockRejectedValueOnce(new Error('transient lock timeout'));
        mocks.currentRevision = 'rev-2';
        mocks.rootBytesByRevision.set('rev-2', new Uint8Array([2, 3, 4]));
        const second = await createProjectBackup({ maxCount: 1, now: () => 1_700_000_060_000 });
        expect(second.status).toBe('created');
        expect(releaseCheckpointAudioRetention).toHaveBeenCalledTimes(1);

        // Next call drains the queued release for the first backup before running.
        await createProjectBackup({ maxCount: 1, now: () => 1_700_000_120_000 });
        expect(releaseCheckpointAudioRetention).toHaveBeenCalledTimes(2);
        expect(releaseCheckpointAudioRetention).toHaveBeenLastCalledWith({
            checkpointId: first.backup.backupId,
            projectOwnerId: 'project-1',
            ownershipToken: first.backup.audioOwnershipToken,
        });
    });

    it('readProjectBackup returns verified record and returns null if stored bytes are tampered', async () => {
        const created = await createProjectBackup({ now: () => 1_700_000_000_000 });
        expect(created.status).toBe('created');
        if (created.status !== 'created') {
            throw new Error('Expected created backup');
        }

        const verified = await readProjectBackup(created.backup.backupId);
        expect(verified).not.toBeNull();
        expect(Array.from(verified!.rootBytes)).toEqual([1, 2, 3, 4]);

        // Tamper stored rootBytes in IndexedDB without updating sha256.
        const db = await openProjectBackupsDatabase();
        await new Promise<void>((resolve, reject) => {
            const tx = db.transaction('backups', 'readwrite');
            tx.objectStore('backups').put({
                ...verified!,
                rootBytes: new Uint8Array([99, 98, 97, 96]),
            });
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(tx.error instanceof Error ? tx.error : new Error('Tamper transaction failed'));
        });

        expect(await readProjectBackup(created.backup.backupId)).toBeNull();
        expect(settlePendingProjectWritesAndCaptureRevision).toHaveBeenCalled();
        expect(logger.warn).not.toHaveBeenCalled();
    });

    it('reuses the latest backup at the same revision when reuseIfUnchanged is true', async () => {
        const first = await createProjectBackup({ now: () => 1_700_000_000_000 });
        if (first.status !== 'created') {
            throw new Error('Expected initial backup to succeed');
        }

        expect(await createProjectBackup({ now: () => 1_700_000_030_000 })).toEqual({
            status: 'skipped',
            reason: 'unchanged',
        });

        const reused = await createProjectBackup({
            reuseIfUnchanged: true,
            now: () => 1_700_000_060_000,
        });
        expect(reused).toEqual({ status: 'created', backup: first.backup });
        expect(await listProjectBackups('project-1')).toHaveLength(1);
    });

    it('keeps a pinned backup across maxCount newer backups until releaseProjectBackupPin is called', async () => {
        const pinned = await createProjectBackup({
            maxCount: 2,
            pinFromAutoPrune: true,
            now: () => 1_700_000_000_000,
        });
        if (pinned.status !== 'created') {
            throw new Error('Expected pinned backup to succeed');
        }

        mocks.currentRevision = 'rev-2';
        mocks.rootBytesByRevision.set('rev-2', new Uint8Array([2, 2, 2]));
        await createProjectBackup({ maxCount: 2, now: () => 1_700_000_060_000 });

        mocks.currentRevision = 'rev-3';
        mocks.rootBytesByRevision.set('rev-3', new Uint8Array([3, 3, 3]));
        await createProjectBackup({ maxCount: 2, now: () => 1_700_000_120_000 });

        const retainedWhilePinned = await listProjectBackups('project-1');
        expect(retainedWhilePinned).toHaveLength(3);
        expect(retainedWhilePinned.some((entry) => entry.backupId === pinned.backup.backupId)).toBe(true);
        expect(releaseCheckpointAudioRetention).not.toHaveBeenCalled();

        releaseProjectBackupPin(pinned.backup.backupId);

        mocks.currentRevision = 'rev-4';
        mocks.rootBytesByRevision.set('rev-4', new Uint8Array([4, 4, 4]));
        await createProjectBackup({ maxCount: 2, now: () => 1_700_000_180_000 });

        const afterRelease = await listProjectBackups('project-1');
        expect(afterRelease).toHaveLength(2);
        expect(afterRelease.some((entry) => entry.backupId === pinned.backup.backupId)).toBe(false);
        expect(releaseCheckpointAudioRetention).toHaveBeenCalledWith({
            checkpointId: pinned.backup.backupId,
            projectOwnerId: 'project-1',
            ownershipToken: pinned.backup.audioOwnershipToken,
        });
    });

    it('refcounts duplicate pins when reuseIfUnchanged and pinFromAutoPrune are both true twice', async () => {
        const first = await createProjectBackup({
            maxCount: 1,
            reuseIfUnchanged: true,
            pinFromAutoPrune: true,
            now: () => 1_700_000_000_000,
        });
        const second = await createProjectBackup({
            maxCount: 1,
            reuseIfUnchanged: true,
            pinFromAutoPrune: true,
            now: () => 1_700_000_030_000,
        });
        if (first.status !== 'created' || second.status !== 'created') {
            throw new Error('Expected both pinned backups to succeed');
        }
        expect(second.backup.backupId).toBe(first.backup.backupId);

        // First release decrements refcount from 2 to 1; backup stays protected.
        releaseProjectBackupPin(first.backup.backupId);

        mocks.currentRevision = 'rev-2';
        mocks.rootBytesByRevision.set('rev-2', new Uint8Array([2, 2, 2]));
        await createProjectBackup({ maxCount: 1, now: () => 1_700_000_060_000 });

        const stillPinned = await listProjectBackups('project-1');
        expect(stillPinned).toHaveLength(2);
        expect(stillPinned.some((entry) => entry.backupId === first.backup.backupId)).toBe(true);

        // Second release decrements refcount from 1 to 0; next backup prunes it.
        releaseProjectBackupPin(first.backup.backupId);

        mocks.currentRevision = 'rev-3';
        mocks.rootBytesByRevision.set('rev-3', new Uint8Array([3, 3, 3]));
        await createProjectBackup({ maxCount: 1, now: () => 1_700_000_120_000 });

        const afterFinalRelease = await listProjectBackups('project-1');
        expect(afterFinalRelease).toHaveLength(1);
        expect(afterFinalRelease.some((entry) => entry.backupId === first.backup.backupId)).toBe(false);
    });

    it('suppresses notifyUser on failure when notifyOnFailure is false while still returning failed', async () => {
        mocks.ensureDurable.mockResolvedValueOnce({ status: 'failed', failedIds: ['buf-missing'] });
        const durabilityFailure = await createProjectBackup({ notifyOnFailure: false });
        expect(durabilityFailure).toEqual({
            status: 'failed',
            reason: 'audio-durability-failed',
            message: expect.stringContaining('buf-missing'),
        });
        expect(notifyUser).not.toHaveBeenCalled();

        vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(() => {
            throw new Error('Disk error');
        });
        const writeFailure = await createProjectBackup({ notifyOnFailure: false });
        expect(writeFailure).toEqual({
            status: 'failed',
            reason: 'write-failed',
            message: 'Disk error',
        });
        expect(notifyUser).not.toHaveBeenCalled();
    });
});
