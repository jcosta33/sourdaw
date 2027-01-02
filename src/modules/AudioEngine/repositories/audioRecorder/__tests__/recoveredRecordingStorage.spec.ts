import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';

import {
    RECORDING_ORPHAN_EXPIRY_MS,
    recordingLockName,
    recordingMetaFileName,
    recordingPcmFileName,
    type RecoverableRecordingTake,
    type RecordingTakeMetadata,
} from '../../../models/RecordingRecovery';
import { WAV_HEADER_BYTES } from '../../../models/RecordingWavLimits';
import { acquireRecordingTakeLock } from '../acquireRecordingTakeLock';
import { discardRecoverableRecording } from '../discardRecoverableRecording';
import { listRecoverableRecordings } from '../listRecoverableRecordings';
import { liveLoopRecordingTempFiles } from '../loopRecordingTempFiles';
import { readRecoveredRecordingPcm } from '../readRecoveredRecordingPcm';
import { activeSessions, recordingTempFilesBeingRead, type RecordingSession } from '../recordingSession';
import { removeRecordingTempFile } from '../removeRecordingTempFile';
import { writeRecordingTakeMetadata } from '../writeRecordingTakeMetadata';

class InMemoryOpfsRoot {
    files = new Map<string, Uint8Array>();
    removeErrors = new Map<string, Error[]>();

    [Symbol.asyncIterator](): AsyncGenerator<[string, FileSystemFileHandle]> {
        return this.entries();
    }

    async *entries(): AsyncGenerator<[string, FileSystemFileHandle]> {
        for (const name of this.files.keys()) {
            yield [name, this.makeHandle(name)];
        }
    }

    private makeHandle(name: string): FileSystemFileHandle {
        return {
            kind: 'file',
            name,
            getFile: async () => {
                const bytes = this.files.get(name);
                if (!bytes) {
                    throw new DOMException(`Missing file ${name}`, 'NotFoundError');
                }
                return {
                    size: bytes.byteLength,
                    text: async () => new TextDecoder().decode(bytes),
                    slice: (start = 0, end = bytes.byteLength) => ({
                        arrayBuffer: async () => bytes.slice(start, end).buffer,
                    }),
                } as unknown as File;
            },
            createWritable: async () => {
                let written = new Uint8Array(0);
                return {
                    write: async (data: string | BufferSource) => {
                        if (typeof data === 'string') {
                            written = new TextEncoder().encode(data);
                        } else if (data instanceof ArrayBuffer) {
                            written = new Uint8Array(data);
                        } else {
                            written = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
                        }
                    },
                    close: async () => {
                        this.files.set(name, written);
                    },
                    abort: async () => {},
                } as unknown as FileSystemWritableFileStream;
            },
        } as unknown as FileSystemFileHandle;
    }

    async getFileHandle(name: string, options?: { create?: boolean }): Promise<FileSystemFileHandle> {
        if (!this.files.has(name)) {
            if (options?.create) {
                this.files.set(name, new Uint8Array(0));
            } else {
                throw new DOMException(`Missing file ${name}`, 'NotFoundError');
            }
        }
        return this.makeHandle(name);
    }

    async removeEntry(name: string): Promise<void> {
        const queued = this.removeErrors.get(name);
        const nextError = queued?.shift();
        if (nextError) {
            throw nextError;
        }
        if (!this.files.has(name)) {
            throw new DOMException(`Missing file ${name}`, 'NotFoundError');
        }
        this.files.delete(name);
    }
}

function makeLiveSession(trackId: string, tempFile: string): RecordingSession {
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

function makeMeta(takeId: string, overrides: Partial<RecordingTakeMetadata> = {}): RecordingTakeMetadata {
    return {
        version: 1,
        takeId,
        tempFile: recordingPcmFileName(takeId),
        projectId: 'project-a',
        trackId: 'track-1',
        trackName: 'Guitar',
        startBeat: 12,
        sampleRate: 48_000,
        channelCount: 1,
        latencySeconds: 0.005,
        startedAtMs: 1_700_000_000_000,
        source: 'arrangement',
        ...overrides,
    };
}

function makePcmBytes(samples: readonly number[], trailingGarbageBytes = 0): Uint8Array {
    const pcm = Float32Array.from(samples);
    const out = new Uint8Array(WAV_HEADER_BYTES + pcm.byteLength + trailingGarbageBytes);
    // Reserve header bytes as zeros (simulating unfinalized crash before stop) and write PCM at offset 58.
    out.set(new Uint8Array(pcm.buffer), WAV_HEADER_BYTES);
    for (let index = 0; index < trailingGarbageBytes; index++) {
        out[WAV_HEADER_BYTES + pcm.byteLength + index] = 0xff;
    }
    return out;
}

function makeAudioContext(): AudioContext {
    return {
        createBuffer: vi.fn((channels: number, frames: number, sampleRate: number) => {
            const data = Array.from({ length: channels }, () => new Float32Array(frames));
            return {
                length: frames,
                numberOfChannels: channels,
                sampleRate,
                getChannelData: (channel: number) => data[channel]!,
                copyToChannel: (source: Float32Array, channel: number, offset = 0) =>
                    data[channel]!.set(source, offset),
            } as AudioBuffer;
        }),
    } as unknown as AudioContext;
}

describe('recoveredRecordingStorage', () => {
    let root: InMemoryOpfsRoot;
    const originalStorage = Object.getOwnPropertyDescriptor(navigator, 'storage');
    const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');

    beforeEach(() => {
        root = new InMemoryOpfsRoot();
        Object.defineProperty(navigator, 'storage', {
            configurable: true,
            value: { getDirectory: vi.fn().mockResolvedValue(root) },
        });
        Object.defineProperty(navigator, 'locks', {
            configurable: true,
            value: createControlledLockManager().locks,
        });
        vi.spyOn(Date, 'now').mockReturnValue(1_700_000_100_000);
    });

    afterEach(() => {
        activeSessions.clear();
        recordingTempFilesBeingRead.clear();
        liveLoopRecordingTempFiles.clear();
        vi.restoreAllMocks();
        if (originalStorage) {
            Object.defineProperty(navigator, 'storage', originalStorage);
        } else {
            Reflect.deleteProperty(navigator, 'storage');
        }
        if (originalLocks) {
            Object.defineProperty(navigator, 'locks', originalLocks);
        } else {
            Reflect.deleteProperty(navigator, 'locks');
        }
    });

    it('lists recoverable takes sorted newest-first, filtering by projectId, active locks, expiry, and frames', async () => {
        const older = makeMeta('take-older', { projectId: 'project-a', startedAtMs: 1_700_000_010_000 });
        const newer = makeMeta('take-newer', {
            projectId: 'project-a',
            startedAtMs: 1_700_000_090_000,
            channelCount: 2,
            source: 'loopStation',
        });
        const otherProject = makeMeta('take-other-proj', { projectId: 'project-b', startedAtMs: 1_700_000_095_000 });
        const unsavedProject = makeMeta('take-unsaved', { projectId: null, startedAtMs: 1_700_000_080_000 });
        const lockedOtherTab = makeMeta('take-locked', { projectId: 'project-a', startedAtMs: 1_700_000_099_000 });
        const heldThisTab = makeMeta('take-held-local', { projectId: 'project-a', startedAtMs: 1_700_000_098_000 });
        const emptyTake = makeMeta('take-empty', { projectId: 'project-a', startedAtMs: 1_700_000_097_000 });
        const expiredTake = makeMeta('take-expired', {
            projectId: 'project-a',
            startedAtMs: 1_700_000_100_000 - RECORDING_ORPHAN_EXPIRY_MS,
        });

        await writeRecordingTakeMetadata(older);
        root.files.set(older.tempFile, makePcmBytes([0.25, -0.5, 0.75], 3));

        await writeRecordingTakeMetadata(newer);
        root.files.set(newer.tempFile, makePcmBytes([0.1, -0.1, 0.2, -0.2], 7));

        await writeRecordingTakeMetadata(otherProject);
        root.files.set(otherProject.tempFile, makePcmBytes([0.5]));

        await writeRecordingTakeMetadata(unsavedProject);
        root.files.set(unsavedProject.tempFile, makePcmBytes([0.5]));

        await writeRecordingTakeMetadata(lockedOtherTab);
        root.files.set(lockedOtherTab.tempFile, makePcmBytes([0.5]));
        const releaseOtherTabLock = await acquireRecordingTakeLock(lockedOtherTab.takeId);

        await writeRecordingTakeMetadata(heldThisTab);
        root.files.set(heldThisTab.tempFile, makePcmBytes([0.5]));
        activeSessions.set('track-1', makeLiveSession('track-1', heldThisTab.tempFile));

        await writeRecordingTakeMetadata(emptyTake);
        root.files.set(emptyTake.tempFile, makePcmBytes([], 3));

        await writeRecordingTakeMetadata(expiredTake);
        root.files.set(expiredTake.tempFile, makePcmBytes([0.5, -0.5]));

        try {
            const projectATakes = await listRecoverableRecordings('project-a');
            expect(projectATakes.map((take) => take.takeId)).toEqual(['take-newer', 'take-older']);
            expect(projectATakes[0]).toMatchObject({
                frameCount: 2,
                durationSeconds: 2 / 48_000,
                byteLength: WAV_HEADER_BYTES + 16 + 7,
                source: 'loopStation',
            });
            expect(projectATakes[1]).toMatchObject({
                frameCount: 3,
                durationSeconds: 3 / 48_000,
                byteLength: WAV_HEADER_BYTES + 12 + 3,
                source: 'arrangement',
            });

            const unsavedTakes = await listRecoverableRecordings(null);
            expect(unsavedTakes.map((take) => take.takeId)).toEqual(['take-unsaved']);

            const allTakes = await listRecoverableRecordings();
            expect(allTakes.map((take) => take.takeId)).toEqual([
                'take-other-proj',
                'take-newer',
                'take-unsaved',
                'take-older',
            ]);
        } finally {
            await releaseOtherTabLock();
        }
    });

    it('reads mono and stereo crashed takes across bounded windows while rounding down mid-frame tail writes', async () => {
        const monoSamples = Array.from({ length: 65_540 }, (_, index) => ((index % 17) - 8) / 16);
        const monoMeta = makeMeta('take-mono-long', { channelCount: 1 });
        root.files.set(monoMeta.tempFile, makePcmBytes(monoSamples, 3));
        const monoTake: RecoverableRecordingTake = {
            ...monoMeta,
            frameCount: monoSamples.length,
            durationSeconds: monoSamples.length / 48_000,
            byteLength: WAV_HEADER_BYTES + monoSamples.length * 4 + 3,
        };

        const monoResult = await readRecoveredRecordingPcm(monoTake, makeAudioContext());
        expect(monoResult?.frameCount).toBe(monoSamples.length);
        expect(monoResult?.buffer.numberOfChannels).toBe(1);
        expect(monoResult?.buffer.getChannelData(0)[0]).toBeCloseTo(monoSamples[0]!, 5);
        expect(monoResult?.buffer.getChannelData(0)[65_536]).toBeCloseTo(monoSamples[65_536]!, 5);
        expect(monoResult?.buffer.getChannelData(0)[monoSamples.length - 1]).toBeCloseTo(
            monoSamples[monoSamples.length - 1]!,
            5
        );

        const stereoMeta = makeMeta('take-stereo-trunc', { channelCount: 2 });
        root.files.set(stereoMeta.tempFile, makePcmBytes([0.25, -0.5, 0.75, -0.125], 7));
        const stereoTake: RecoverableRecordingTake = {
            ...stereoMeta,
            frameCount: 2,
            durationSeconds: 2 / 48_000,
            byteLength: WAV_HEADER_BYTES + 16 + 7,
        };

        const stereoResult = await readRecoveredRecordingPcm(stereoTake, makeAudioContext());
        expect(stereoResult?.frameCount).toBe(2);
        expect(stereoResult?.buffer.numberOfChannels).toBe(2);
        expect(Array.from(stereoResult!.buffer.getChannelData(0))).toEqual([0.25, 0.75]);
        expect(Array.from(stereoResult!.buffer.getChannelData(1))).toEqual([-0.5, -0.125]);
    });

    it('returns null from readRecoveredRecordingPcm when empty or locked', async () => {
        const meta = makeMeta('take-locked-read');
        root.files.set(meta.tempFile, makePcmBytes([0.5]));
        const take: RecoverableRecordingTake = {
            ...meta,
            frameCount: 1,
            durationSeconds: 1 / 48_000,
            byteLength: WAV_HEADER_BYTES + 4,
        };

        const release = await acquireRecordingTakeLock(meta.takeId);
        try {
            await expect(readRecoveredRecordingPcm(take, makeAudioContext())).resolves.toBeNull();
        } finally {
            await release();
        }

        root.files.set(meta.tempFile, makePcmBytes([], 2));
        await expect(readRecoveredRecordingPcm(take, makeAudioContext())).resolves.toBeNull();
    });

    it('discards both pcm and metadata when unlocked, ignores NotFoundError, and refuses when locked', async () => {
        const meta = makeMeta('take-discard');
        await writeRecordingTakeMetadata(meta);
        root.files.set(meta.tempFile, makePcmBytes([0.25]));

        const release = await acquireRecordingTakeLock(meta.takeId);
        await expect(discardRecoverableRecording(meta.takeId)).resolves.toBe(false);
        expect(root.files.has(meta.tempFile)).toBe(true);
        expect(root.files.has(recordingMetaFileName(meta.takeId))).toBe(true);
        await release();

        await expect(discardRecoverableRecording(meta.takeId)).resolves.toBe(true);
        expect(root.files.has(meta.tempFile)).toBe(false);
        expect(root.files.has(recordingMetaFileName(meta.takeId))).toBe(false);

        // Missing entries still return true without throwing NotFoundError.
        await expect(discardRecoverableRecording('missing-take')).resolves.toBe(true);

        // Non-NotFoundError removal failures return false so callers retain store state.
        const failMeta = makeMeta('take-discard-fail');
        await writeRecordingTakeMetadata(failMeta);
        root.files.set(failMeta.tempFile, makePcmBytes([0.25]));
        root.removeErrors.set(failMeta.tempFile, [new DOMException('locked by OS', 'NoModificationAllowedError')]);
        await expect(discardRecoverableRecording(failMeta.takeId)).resolves.toBe(false);
        expect(root.files.has(failMeta.tempFile)).toBe(true);
    });

    it('retries transient NoModificationAllowedError on removeRecordingTempFile and releases take lock after removal settles', async () => {
        vi.useFakeTimers();
        try {
            const takeId = 'take-retry';
            const meta = makeMeta(takeId);
            await writeRecordingTakeMetadata(meta);
            root.files.set(meta.tempFile, makePcmBytes([0.25]));
            root.removeErrors.set(meta.tempFile, [new DOMException('busy', 'NoModificationAllowedError')]);

            const releaseTakeLock = await acquireRecordingTakeLock(takeId);
            const session: Pick<RecordingSession, 'tempFile' | 'releaseTakeLock'> = {
                tempFile: meta.tempFile,
                releaseTakeLock,
            };

            removeRecordingTempFile(session);
            expect(session.tempFile).toBeNull();
            expect(session.releaseTakeLock).toBeNull();

            // Lock remains held while the retry timer has not yet fired.
            await vi.advanceTimersByTimeAsync(10);
            const lockedCheck = await navigator.locks.request(
                recordingLockName(takeId),
                { ifAvailable: true },
                (lock) => Boolean(lock)
            );
            expect(lockedCheck).toBe(false);

            await vi.advanceTimersByTimeAsync(50);
            await vi.advanceTimersByTimeAsync(0);
            expect(root.files.has(meta.tempFile)).toBe(false);
            expect(root.files.has(recordingMetaFileName(takeId))).toBe(false);

            const unlockedCheck = await navigator.locks.request(
                recordingLockName(takeId),
                { ifAvailable: true },
                (lock) => Boolean(lock)
            );
            expect(unlockedCheck).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });
});
