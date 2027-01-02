import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';

import {
    RECORDING_ORPHAN_EXPIRY_MS,
    recordingLockName,
    recordingMetaFileName,
    recordingPcmFileName,
    type RecordingTakeMetadata,
} from '../../../models/RecordingRecovery';
import { WAV_HEADER_BYTES } from '../../../models/RecordingWavLimits';

import type { RecordingSession } from '../recordingSession';

vi.mock('#/infra/logger/appLogger', () => ({
    logger: {
        warn: vi.fn(),
        error: vi.fn(),
        info: vi.fn(),
        debug: vi.fn(),
    },
}));

type FakeEntry =
    | {
          kind: 'file';
          bytes?: Uint8Array;
          getFile?: () => Promise<{ size: number; text: () => Promise<string> }>;
      }
    | { kind: 'directory' };

class FakeRecordingRoot {
    files = new Map<string, FakeEntry>();
    removed: string[] = [];

    // A real FileSystemDirectoryHandle aliases Symbol.asyncIterator to entries.
    [Symbol.asyncIterator](): AsyncGenerator<[string, FakeEntry]> {
        return this.entries();
    }

    async *entries(): AsyncGenerator<[string, FakeEntry]> {
        for (const [name, handle] of this.files) {
            yield [name, handle];
        }
    }

    async getFileHandle(name: string): Promise<FakeEntry> {
        const entry = this.files.get(name);
        if (!entry || entry.kind !== 'file') {
            throw new DOMException(`File not found: ${name}`, 'NotFoundError');
        }
        return entry;
    }

    async removeEntry(name: string): Promise<void> {
        this.removed.push(name);
        this.files.delete(name);
    }

    addFile(name: string, bytes: Uint8Array): void {
        this.files.set(name, {
            kind: 'file',
            bytes,
            getFile: async () => ({
                size: bytes.byteLength,
                text: async () => new TextDecoder().decode(bytes),
            }),
        });
    }

    addMetadata(meta: RecordingTakeMetadata): void {
        this.addFile(recordingMetaFileName(meta.takeId), new TextEncoder().encode(JSON.stringify(meta)));
    }
}

function makeMetadata(takeId: string, overrides: Partial<RecordingTakeMetadata> = {}): RecordingTakeMetadata {
    return {
        version: 1,
        takeId,
        tempFile: recordingPcmFileName(takeId),
        projectId: 'project-1',
        trackId: 'track-1',
        trackName: 'Vocal',
        startBeat: 4,
        sampleRate: 48_000,
        channelCount: 1,
        latencySeconds: 0.01,
        startedAtMs: Date.now() - 60_000,
        source: 'arrangement',
        ...overrides,
    };
}

function make_live_session(trackId: string, tempFile: string): RecordingSession {
    return {
        trackId,
        mediaStream: null,
        sourceNode: null,
        recordingNode: null,
        recordingWorker: null,
        captureSampleRate: 48_000,
        channelCount: 1,
        status: 'recording',
        onTerminal: null,
        stopFlushTimer: null,
        producerStopFrameCount: null,
        tempFile,
    };
}

function install_recording_storage(root: FakeRecordingRoot | null): void {
    Object.defineProperty(globalThis.navigator, 'storage', {
        configurable: true,
        value: root === null ? undefined : { getDirectory: vi.fn().mockResolvedValue(root) },
    });
}

describe('sweepAbandonedRecordingTempFilesOnce', () => {
    // Each test loads a fresh module graph so the once-per-app-run guard and
    // the session map it reads start empty and deterministic.
    type SweepModule = typeof import('../sweepAbandonedRecordingTempFiles');
    type SessionModule = typeof import('../recordingSession');
    let sweep: SweepModule['sweepAbandonedRecordingTempFilesOnce'];
    let activeSessions: SessionModule['activeSessions'];
    let recordingTempFilesBeingRead: SessionModule['recordingTempFilesBeingRead'];
    const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');

    beforeEach(async () => {
        vi.resetModules();
        ({ sweepAbandonedRecordingTempFilesOnce: sweep } = await import('../sweepAbandonedRecordingTempFiles'));
        ({ activeSessions, recordingTempFilesBeingRead } = await import('../recordingSession'));
    });

    afterEach(() => {
        if (originalLocks) {
            Object.defineProperty(navigator, 'locks', originalLocks);
        } else {
            Reflect.deleteProperty(navigator, 'locks');
        }
    });

    it('removes an unrecoverable leftover temp file without metadata', async () => {
        const root = new FakeRecordingRoot();
        root.files.set('rec-tmp-crashed-take.pcm', { kind: 'file' });
        install_recording_storage(root);

        sweep();
        await vi.waitFor(() => expect(root.removed).toEqual(['rec-tmp-crashed-take.pcm']));
        expect(root.files.size).toBe(0);
    });

    it('spares valid non-expired non-empty recoverable takes and their metadata', async () => {
        const root = new FakeRecordingRoot();
        const takeId = 'recoverable-1';
        root.addFile(recordingPcmFileName(takeId), new Uint8Array(WAV_HEADER_BYTES + 16));
        root.addMetadata(makeMetadata(takeId));
        root.addFile('rec-tmp-no-meta.pcm', new Uint8Array(WAV_HEADER_BYTES + 16));
        install_recording_storage(root);

        sweep();
        await vi.waitFor(() => expect(root.removed).toEqual(['rec-tmp-no-meta.pcm']));
        expect(root.files.has(recordingPcmFileName(takeId))).toBe(true);
        expect(root.files.has(recordingMetaFileName(takeId))).toBe(true);
    });

    it('sweeps zero-frame, expired, corrupt-metadata, crswap, and orphan-meta entries', async () => {
        const root = new FakeRecordingRoot();
        const zeroId = 'zero-frames';
        root.addFile(recordingPcmFileName(zeroId), new Uint8Array(WAV_HEADER_BYTES));
        root.addMetadata(makeMetadata(zeroId));

        const expiredId = 'expired-take';
        root.addFile(recordingPcmFileName(expiredId), new Uint8Array(WAV_HEADER_BYTES + 32));
        root.addMetadata(makeMetadata(expiredId, { startedAtMs: Date.now() - RECORDING_ORPHAN_EXPIRY_MS - 1_000 }));

        const corruptId = 'corrupt-meta';
        root.addFile(recordingPcmFileName(corruptId), new Uint8Array(WAV_HEADER_BYTES + 32));
        root.addFile(recordingMetaFileName(corruptId), new TextEncoder().encode('{bad json'));

        root.addFile('rec-tmp-stale-swap.pcm.crswap', new Uint8Array(12));
        root.addMetadata(makeMetadata('orphan-meta'));

        install_recording_storage(root);

        sweep();
        await vi.waitFor(() =>
            expect([...root.removed].sort()).toEqual(
                [
                    recordingPcmFileName(zeroId),
                    recordingMetaFileName(zeroId),
                    recordingPcmFileName(expiredId),
                    recordingMetaFileName(expiredId),
                    recordingPcmFileName(corruptId),
                    recordingMetaFileName(corruptId),
                    'rec-tmp-stale-swap.pcm.crswap',
                    recordingMetaFileName('orphan-meta'),
                ].sort()
            )
        );
        expect(root.files.size).toBe(0);
    });

    it('spares any take, crswap, or metadata whose Web Lock is held by another tab', async () => {
        const lockManager = createControlledLockManager();
        Object.defineProperty(navigator, 'locks', { configurable: true, value: lockManager.locks });

        const releaseLock = Promise.withResolvers<void>();
        const lockHeld = Promise.withResolvers<void>();
        void lockManager.locks.request(recordingLockName('other-tab'), () => {
            lockHeld.resolve();
            return releaseLock.promise;
        });
        await lockHeld.promise;

        const root = new FakeRecordingRoot();
        root.addFile(recordingPcmFileName('other-tab'), new Uint8Array(WAV_HEADER_BYTES));
        root.addFile(`${recordingPcmFileName('other-tab')}.crswap`, new Uint8Array(8));
        root.addMetadata(makeMetadata('other-tab'));
        root.addFile('rec-tmp-unlocked.pcm', new Uint8Array(WAV_HEADER_BYTES));
        install_recording_storage(root);

        try {
            sweep();
            await vi.waitFor(() => expect(root.removed).toEqual(['rec-tmp-unlocked.pcm']));
            expect(root.files.has(recordingPcmFileName('other-tab'))).toBe(true);
            expect(root.files.has(`${recordingPcmFileName('other-tab')}.crswap`)).toBe(true);
            expect(root.files.has(recordingMetaFileName('other-tab'))).toBe(true);
        } finally {
            releaseLock.resolve();
        }
    });

    it('never touches entries that are not recording temp files', async () => {
        const root = new FakeRecordingRoot();
        root.files.set('rec-tmp-crashed-take.pcm', { kind: 'file' });
        root.files.set('rec-tmp.pcm', { kind: 'file' });
        root.files.set('rec-tmp-.pcm', { kind: 'file' });
        root.files.set('rec-tmp-take.wav', { kind: 'file' });
        root.files.set('recording-take.pcm', { kind: 'file' });
        root.files.set('renders', { kind: 'directory' });
        install_recording_storage(root);

        sweep();
        await vi.waitFor(() => expect(root.removed).toEqual(['rec-tmp-crashed-take.pcm']));
        expect([...root.files.keys()].sort()).toEqual([
            'rec-tmp-.pcm',
            'rec-tmp-take.wav',
            'rec-tmp.pcm',
            'recording-take.pcm',
            'renders',
        ]);
    });

    it('spares the temp file of a session this run is still recording', async () => {
        const root = new FakeRecordingRoot();
        root.files.set('rec-tmp-crashed-take.pcm', { kind: 'file' });
        root.files.set('rec-tmp-live-take.pcm', { kind: 'file' });
        install_recording_storage(root);
        activeSessions.set('track-live', make_live_session('track-live', 'rec-tmp-live-take.pcm'));

        sweep();
        await vi.waitFor(() => expect(root.removed).toEqual(['rec-tmp-crashed-take.pcm']));
        expect(root.files.has('rec-tmp-live-take.pcm')).toBe(true);
    });

    it('spares a retired take still held by its pending read', async () => {
        const root = new FakeRecordingRoot();
        const held = 'rec-tmp-retired-pending-read.pcm';
        root.files.set(held, { kind: 'file' });
        root.files.set('rec-tmp-crashed-take.pcm', { kind: 'file' });
        install_recording_storage(root);
        recordingTempFilesBeingRead.add(held);

        sweep();
        await vi.waitFor(() => expect(root.removed).toEqual(['rec-tmp-crashed-take.pcm']));
        expect(root.files.has(held)).toBe(true);
    });

    // The sweep awaits the directory between entries, so a session starting on
    // the same first-use tick registers while the enumeration is still
    // walking. Its file is on disk before the sweep begins but held by no
    // session yet; only a live test per entry can spare it.
    it('spares a session that registers while the enumeration is still walking', async () => {
        const root = new FakeRecordingRoot();
        root.files.set('rec-tmp-crashed-take.pcm', { kind: 'file' });
        root.files.set('rec-tmp-late-session.pcm', { kind: 'file' });
        install_recording_storage(root);

        const originalRemove = root.removeEntry.bind(root);
        root.removeEntry = (name: string) =>
            originalRemove(name).then(() => {
                activeSessions.set('track-late', make_live_session('track-late', 'rec-tmp-late-session.pcm'));
            });

        sweep();
        await vi.waitFor(() => expect(root.removed).toEqual(['rec-tmp-crashed-take.pcm']));
        expect(root.files.has('rec-tmp-late-session.pcm')).toBe(true);
    });

    it('spares a live Loop Station backing without registering an arrangement session', async () => {
        const { liveLoopRecordingTempFiles } = await import('../loopRecordingTempFiles');
        const root = new FakeRecordingRoot();
        const name = 'rec-tmp-live-slot.pcm';
        root.files.set(name, { kind: 'file' });
        root.files.set('rec-tmp-crashed-take.pcm', { kind: 'file' });
        install_recording_storage(root);
        liveLoopRecordingTempFiles.add(name);
        try {
            sweep();
            await vi.waitFor(() => expect(root.removed).toEqual(['rec-tmp-crashed-take.pcm']));
            expect(root.files.has(name)).toBe(true);
            expect(activeSessions.size).toBe(0);
        } finally {
            liveLoopRecordingTempFiles.delete(name);
        }
    });

    it('finds nothing to do when OPFS is unavailable', async () => {
        install_recording_storage(null);

        expect(() => sweep()).not.toThrow();
        expect(logger.debug).not.toHaveBeenCalledWith('Recording temp file sweep failed', expect.anything());
    });

    it('runs at most once per app run and swallows its own failure', async () => {
        const getDirectory = vi.fn().mockRejectedValue(new Error('storage gone'));
        Object.defineProperty(globalThis.navigator, 'storage', {
            configurable: true,
            value: { getDirectory },
        });

        sweep();
        sweep();
        await vi.waitFor(() => {
            expect(getDirectory).toHaveBeenCalledTimes(1);
            expect(logger.debug).toHaveBeenCalledWith('Recording temp file sweep failed', expect.any(Error));
        });
    });
});
