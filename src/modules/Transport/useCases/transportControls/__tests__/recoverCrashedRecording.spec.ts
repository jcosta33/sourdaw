import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultTrackState, trackStore, type Track } from '#/modules/Arrangement/stores';
import { commitRecording } from '#/modules/Arrangement/useCases';
import {
    cacheAudioBuffer,
    discardRecoverableRecording,
    ensureCachedAudioBuffersDurable,
    listRecoverableRecordings,
    openCachedAudioBufferHold,
    readRecoveredRecordingPcm,
} from '#/modules/AudioEngine/useCases';
import { executeAppActionBatch } from '#/modules/Command/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    defaultRecoveredRecordingsStoreState,
    type RecoverableRecordingTakeItem,
    recoveredRecordingsScanState,
    recoveredRecordingsStore,
} from '../../../stores/recoveredRecordingsStore';
import { tempoMapStore } from '../../../stores/tempoMapStore';
import { defaultTransportState, transportStore } from '../../../stores/transportStore';
import { discardRecoveredRecordingTake } from '../discardRecoveredRecordingTake';
import { initRecoverableRecordingTracking } from '../initRecoverableRecordingTracking';
import { recoverCrashedRecording } from '../recoverCrashedRecording';
import { scanRecoverableRecordings } from '../scanRecoverableRecordings';

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    listRecoverableRecordings: vi.fn(),
    readRecoveredRecordingPcm: vi.fn(),
    discardRecoverableRecording: vi.fn(),
    cacheAudioBuffer: vi.fn(),
    openCachedAudioBufferHold: vi.fn(),
    ensureCachedAudioBuffersDurable: vi.fn(),
}));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    commitRecording: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeAppActionBatch: vi.fn(),
}));

vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>()),
    captureProjectRootIdentity: vi.fn(() => 'root-1'),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

const PROJECT_A = '11111111-1111-4111-8111-111111111111';
const PROJECT_B = '22222222-2222-4222-8222-222222222222';

function makeTake(overrides: Partial<RecoverableRecordingTakeItem> = {}): RecoverableRecordingTakeItem {
    return {
        version: 1,
        takeId: 'take-1',
        tempFile: 'rec-tmp-take-1.pcm',
        projectId: PROJECT_A,
        trackId: 'track-1',
        trackName: 'Vocal',
        startBeat: 8,
        sampleRate: 48_000,
        channelCount: 1,
        latencySeconds: 0.01,
        startedAtMs: 1_700_000_000_000,
        source: 'arrangement',
        frameCount: 96_000,
        durationSeconds: 2,
        byteLength: 58 + 96_000 * 4,
        ...overrides,
    };
}

function makeAudioTrack(id: string, name = 'Vocal'): Track {
    return {
        id,
        name,
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#3b82f6',
        clips: [],
        devices: [],
        sends: [],
        midiFx: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
    };
}

function setSettledProject(projectId: string, loading = false): void {
    projectStore.set({
        ...defaultProjectStoreState,
        projectId,
        initialized: true,
        loading,
        identityMigrationPending: false,
        identityPersistencePending: false,
    });
}

function makeDecodedBuffer(durationSeconds = 2): AudioBuffer {
    return {
        duration: durationSeconds,
        length: Math.round(durationSeconds * 48_000),
        numberOfChannels: 1,
        sampleRate: 48_000,
    } as AudioBuffer;
}

describe('recoverCrashedRecording and tracking', () => {
    let retainMock: ReturnType<typeof vi.fn<(id: string) => void>>;
    let releaseHoldMock: ReturnType<typeof vi.fn<() => void>>;
    let releaseDurabilityMock: ReturnType<typeof vi.fn<() => void>>;

    beforeEach(() => {
        vi.clearAllMocks();
        retainMock = vi.fn<(id: string) => void>();
        releaseHoldMock = vi.fn<() => void>();
        releaseDurabilityMock = vi.fn<() => void>();
        vi.mocked(openCachedAudioBufferHold).mockReturnValue({
            retain: retainMock,
            release: releaseHoldMock,
        });
        vi.mocked(ensureCachedAudioBuffersDurable).mockResolvedValue({
            status: 'durable',
            isCurrent: () => true,
            release: releaseDurabilityMock,
        });
        vi.mocked(captureProjectRootIdentity).mockReturnValue('root-1');
        vi.mocked(discardRecoverableRecording).mockResolvedValue(true);
        vi.mocked(commitRecording).mockResolvedValue(undefined);
        vi.mocked(executeAppActionBatch).mockResolvedValue({ status: 'committed' } as Awaited<
            ReturnType<typeof executeAppActionBatch>
        >);

        transportStore.set({ ...defaultTransportState, tempo: 120 });
        tempoMapStore.set({ changes: [] });
        trackStore.set(defaultTrackState);
        recoveredRecordingsStore.set(defaultRecoveredRecordingsStoreState);
        projectStore.set({ ...defaultProjectStoreState, loading: true, initialized: false });
    });

    afterEach(() => {
        recoveredRecordingsStore.set(defaultRecoveredRecordingsStoreState);
        trackStore.set(defaultTrackState);
        projectStore.set({ ...defaultProjectStoreState, loading: true, initialized: false });
    });

    it('scans matching project on project load and ignores stale scan results after a project switch', async () => {
        const firstScan = Promise.withResolvers<RecoverableRecordingTakeItem[]>();
        const secondScan = Promise.withResolvers<RecoverableRecordingTakeItem[]>();
        vi.mocked(listRecoverableRecordings)
            .mockReturnValueOnce(firstScan.promise)
            .mockReturnValueOnce(secondScan.promise);

        const unsubscribe = initRecoverableRecordingTracking();
        try {
            expect(listRecoverableRecordings).not.toHaveBeenCalled();

            setSettledProject(PROJECT_A);
            expect(listRecoverableRecordings).toHaveBeenCalledExactlyOnceWith(PROJECT_A);

            // Switch to Project B before Project A's scan finishes.
            setSettledProject(PROJECT_B);
            expect(listRecoverableRecordings).toHaveBeenNthCalledWith(2, PROJECT_B);

            firstScan.resolve([makeTake({ projectId: PROJECT_A })]);
            await Promise.resolve();
            await Promise.resolve();
            // Stale Project A scan must NOT overwrite Project B's store state.
            expect(recoveredRecordingsStore.value).toEqual(defaultRecoveredRecordingsStoreState);

            const takeB = makeTake({ takeId: 'take-b', projectId: PROJECT_B });
            secondScan.resolve([takeB]);
            await vi.waitFor(() => {
                expect(recoveredRecordingsStore.value).toEqual({
                    projectId: PROJECT_B,
                    takes: [takeB],
                });
            });
            expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('1 unfinished recording'), 'warning');
        } finally {
            unsubscribe();
        }
    });

    it('recovers onto an existing audio track as a muted clip at startBeat and discards OPFS files after commit', async () => {
        const take = makeTake({ projectId: PROJECT_A, trackId: 'track-vocal', startBeat: 8 });
        setSettledProject(PROJECT_A);
        trackStore.set({ ...defaultTrackState, tracks: [makeAudioTrack('track-vocal', 'Lead Vocal')] });
        vi.mocked(listRecoverableRecordings).mockResolvedValue([take]);
        await scanRecoverableRecordings(PROJECT_A);

        const buffer = makeDecodedBuffer(2); // 4 beats at 120 BPM
        vi.mocked(readRecoveredRecordingPcm).mockResolvedValue({ buffer, frameCount: 96_000 });
        vi.mocked(commitRecording).mockImplementationOnce(async (clip) => {
            trackStore.update((current) => {
                if (!current) {
                    return current;
                }
                return {
                    ...current,
                    tracks: current.tracks.map((track) =>
                        track.id === clip.trackId ? { ...track, clips: [...track.clips, clip] } : track
                    ),
                };
            });
        });

        const ok = await recoverCrashedRecording(take.takeId);
        expect(ok).toBe(true);
        expect(cacheAudioBuffer).toHaveBeenCalledOnce();
        expect(retainMock).toHaveBeenCalledOnce();
        expect(releaseHoldMock).toHaveBeenCalledOnce();
        expect(commitRecording).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                trackId: 'track-vocal',
                startBeat: 8,
                endBeat: 12,
                muted: true,
                type: 'audio',
                name: 'Recovered recording — align before playback',
            }),
            undefined,
            { shouldExecute: expect.any(Function) }
        );
        expect(ensureCachedAudioBuffersDurable).toHaveBeenCalledOnce();
        expect(discardRecoverableRecording).toHaveBeenCalledExactlyOnceWith(take.takeId);
        expect(recoveredRecordingsStore.value?.takes).toEqual([]);
    });

    it('creates a new audio track and muted clip in one batch when the original track is missing', async () => {
        const take = makeTake({
            projectId: PROJECT_A,
            trackId: 'deleted-track',
            trackName: 'Acoustic Guitar',
            startBeat: 4,
        });
        setSettledProject(PROJECT_A);
        trackStore.set({ ...defaultTrackState, tracks: [] });
        recoveredRecordingsStore.set({ projectId: PROJECT_A, takes: [take] });
        vi.mocked(readRecoveredRecordingPcm).mockResolvedValue({
            buffer: makeDecodedBuffer(1.5),
            frameCount: 72_000,
        });

        const ok = await recoverCrashedRecording(take.takeId);
        expect(ok).toBe(true);
        expect(commitRecording).not.toHaveBeenCalled();
        expect(executeAppActionBatch).toHaveBeenCalledExactlyOnceWith(
            [
                {
                    type: 'addTrack',
                    payload: expect.objectContaining({
                        name: 'Acoustic Guitar',
                        kind: 'audio',
                    }),
                },
                {
                    type: 'addClip',
                    payload: expect.objectContaining({
                        startBeat: 4,
                        endBeat: 7,
                        type: 'audio',
                        muted: true,
                        name: 'Recovered recording — align before playback',
                    }),
                },
            ],
            expect.objectContaining({ source: 'manual', requireCompensation: true })
        );
        expect(ensureCachedAudioBuffersDurable).toHaveBeenCalledOnce();
        expect(discardRecoverableRecording).toHaveBeenCalledExactlyOnceWith(take.takeId);
        expect(recoveredRecordingsStore.value?.takes).toEqual([]);
        expect(releaseHoldMock).toHaveBeenCalledOnce();
    });

    it('keeps OPFS files and store entry intact when commit fails or is refused', async () => {
        const take = makeTake({ projectId: PROJECT_A, trackId: 'track-vocal' });
        setSettledProject(PROJECT_A);
        trackStore.set({ ...defaultTrackState, tracks: [makeAudioTrack('track-vocal')] });
        recoveredRecordingsStore.set({ projectId: PROJECT_A, takes: [take] });
        vi.mocked(readRecoveredRecordingPcm).mockResolvedValue({
            buffer: makeDecodedBuffer(2),
            frameCount: 96_000,
        });

        const refusal = new Error('Ownership changed');
        refusal.name = 'RecordingCommitOwnershipRefusal';
        vi.mocked(commitRecording).mockRejectedValueOnce(refusal);

        await expect(recoverCrashedRecording(take.takeId)).resolves.toBe(false);
        expect(discardRecoverableRecording).not.toHaveBeenCalled();
        expect(recoveredRecordingsStore.value?.takes).toEqual([take]);
        expect(releaseHoldMock).toHaveBeenCalledTimes(1);

        // Missing-track batch conflict also preserves the OPFS take.
        trackStore.set({ ...defaultTrackState, tracks: [] });
        vi.mocked(executeAppActionBatch).mockResolvedValueOnce({ status: 'conflicted' } as Awaited<
            ReturnType<typeof executeAppActionBatch>
        >);
        await expect(recoverCrashedRecording(take.takeId)).resolves.toBe(false);
        expect(discardRecoverableRecording).not.toHaveBeenCalled();
        expect(recoveredRecordingsStore.value?.takes).toEqual([take]);
        expect(releaseHoldMock).toHaveBeenCalledTimes(2);
    });

    it('discards OPFS files and removes store entry only when unlocked', async () => {
        const take = makeTake({ projectId: PROJECT_A });
        recoveredRecordingsStore.set({ projectId: PROJECT_A, takes: [take] });

        vi.mocked(discardRecoverableRecording).mockResolvedValueOnce(false);
        await expect(discardRecoveredRecordingTake(take.takeId)).resolves.toBe(false);
        expect(recoveredRecordingsStore.value?.takes).toEqual([take]);

        vi.mocked(discardRecoverableRecording).mockResolvedValueOnce(true);
        await expect(discardRecoveredRecordingTake(take.takeId)).resolves.toBe(true);
        expect(discardRecoverableRecording).toHaveBeenCalledWith(take.takeId);
        expect(recoveredRecordingsStore.value?.takes).toEqual([]);
    });

    it('keeps OPFS backup and store entry intact when durability fails on existing-track or new-track recovery', async () => {
        const take = makeTake({ projectId: PROJECT_A, trackId: 'track-vocal' });
        setSettledProject(PROJECT_A);
        trackStore.set({ ...defaultTrackState, tracks: [makeAudioTrack('track-vocal')] });
        recoveredRecordingsStore.set({ projectId: PROJECT_A, takes: [take] });
        vi.mocked(readRecoveredRecordingPcm).mockResolvedValue({
            buffer: makeDecodedBuffer(2),
            frameCount: 96_000,
        });
        vi.mocked(commitRecording).mockImplementationOnce(async (clip) => {
            trackStore.update((current) => {
                if (!current) {
                    return current;
                }
                return {
                    ...current,
                    tracks: current.tracks.map((track) =>
                        track.id === clip.trackId ? { ...track, clips: [...track.clips, clip] } : track
                    ),
                };
            });
        });
        vi.mocked(ensureCachedAudioBuffersDurable).mockRejectedValueOnce(new Error('disk full'));

        await expect(recoverCrashedRecording(take.takeId)).resolves.toBe(false);
        expect(discardRecoverableRecording).not.toHaveBeenCalled();
        expect(recoveredRecordingsStore.value?.takes).toEqual([take]);

        // New-track path when durability receipt is superseded (isCurrent returns false).
        trackStore.set({ ...defaultTrackState, tracks: [] });
        vi.mocked(ensureCachedAudioBuffersDurable).mockResolvedValueOnce({
            status: 'durable',
            isCurrent: () => false,
            release: releaseDurabilityMock,
        });

        await expect(recoverCrashedRecording(take.takeId)).resolves.toBe(false);
        expect(releaseDurabilityMock).toHaveBeenCalledOnce();
        expect(discardRecoverableRecording).not.toHaveBeenCalled();
        expect(recoveredRecordingsStore.value?.takes).toEqual([take]);
    });

    it('falls back to a new track when the target track vanishes before commit lands without double-notifying or premature durability', async () => {
        const take = makeTake({ projectId: PROJECT_A, trackId: 'track-vanished', trackName: 'Vanished Vocal' });
        setSettledProject(PROJECT_A);
        trackStore.set({ ...defaultTrackState, tracks: [makeAudioTrack('track-vanished', 'Vanished Vocal')] });
        recoveredRecordingsStore.set({ projectId: PROJECT_A, takes: [take] });
        vi.mocked(readRecoveredRecordingPcm).mockResolvedValue({
            buffer: makeDecodedBuffer(2),
            frameCount: 96_000,
        });
        // Simulate commitRecording swallowing missing-track conflict without adding the clip.
        vi.mocked(commitRecording).mockResolvedValueOnce(undefined);
        vi.mocked(executeAppActionBatch).mockResolvedValueOnce({ status: 'rejected' } as Awaited<
            ReturnType<typeof executeAppActionBatch>
        >);

        await expect(recoverCrashedRecording(take.takeId)).resolves.toBe(false);
        expect(executeAppActionBatch).toHaveBeenCalledOnce();
        expect(ensureCachedAudioBuffersDurable).not.toHaveBeenCalled();
        expect(discardRecoverableRecording).not.toHaveBeenCalled();
        expect(recoveredRecordingsStore.value?.takes).toEqual([take]);
        expect(notifyUser).not.toHaveBeenCalledWith(expect.stringContaining('Audio kept'), expect.anything());
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('could not be added'), 'error');

        // Successful fallback notifies 'Audio kept...' exactly once and discards OPFS backup.
        vi.clearAllMocks();
        vi.mocked(readRecoveredRecordingPcm).mockResolvedValue({
            buffer: makeDecodedBuffer(2),
            frameCount: 96_000,
        });
        vi.mocked(commitRecording).mockResolvedValueOnce(undefined);
        vi.mocked(executeAppActionBatch).mockResolvedValueOnce({ status: 'committed' } as Awaited<
            ReturnType<typeof executeAppActionBatch>
        >);

        await expect(recoverCrashedRecording(take.takeId)).resolves.toBe(true);
        expect(notifyUser).toHaveBeenCalledWith(
            'The original track was removed; recovering onto a new audio track.',
            'info'
        );
        const keptCalls = vi
            .mocked(notifyUser)
            .mock.calls.filter(([msg]) => typeof msg === 'string' && msg.includes('Audio kept'));
        expect(keptCalls).toHaveLength(1);
        expect(ensureCachedAudioBuffersDurable).toHaveBeenCalledOnce();
        expect(discardRecoverableRecording).toHaveBeenCalledExactlyOnceWith(take.takeId);
        expect(recoveredRecordingsStore.value?.takes).toEqual([]);
    });

    it('preserves OPFS backup and store entry on ambiguous batch outcome while ensuring audio durability', async () => {
        const take = makeTake({ projectId: PROJECT_A, trackId: 'missing-track', trackName: 'Ambiguous Track' });
        setSettledProject(PROJECT_A);
        trackStore.set({ ...defaultTrackState, tracks: [] });
        recoveredRecordingsStore.set({ projectId: PROJECT_A, takes: [take] });
        vi.mocked(readRecoveredRecordingPcm).mockResolvedValue({
            buffer: makeDecodedBuffer(2),
            frameCount: 96_000,
        });
        vi.mocked(executeAppActionBatch).mockResolvedValueOnce({
            status: 'ambiguous',
            reason: 'storage timeout',
        } as Awaited<ReturnType<typeof executeAppActionBatch>>);

        await expect(recoverCrashedRecording(take.takeId)).resolves.toBe(false);
        expect(ensureCachedAudioBuffersDurable).toHaveBeenCalledOnce();
        expect(notifyUser).toHaveBeenCalledWith(
            'The recovered recording may have been added to the project. Check the timeline before discarding the backup.',
            'warning'
        );
        expect(discardRecoverableRecording).not.toHaveBeenCalled();
        expect(recoveredRecordingsStore.value?.takes).toEqual([take]);
        expect(releaseHoldMock).toHaveBeenCalledOnce();
    });

    it('discards stale scan result across rapid A -> B -> A project switches', async () => {
        const firstScanA = Promise.withResolvers<RecoverableRecordingTakeItem[]>();
        const scanB = Promise.withResolvers<RecoverableRecordingTakeItem[]>();
        const secondScanA = Promise.withResolvers<RecoverableRecordingTakeItem[]>();
        vi.mocked(listRecoverableRecordings)
            .mockReturnValueOnce(firstScanA.promise)
            .mockReturnValueOnce(scanB.promise)
            .mockReturnValueOnce(secondScanA.promise);

        const unsubscribe = initRecoverableRecordingTracking();
        try {
            setSettledProject(PROJECT_A);
            setSettledProject(PROJECT_B);
            setSettledProject(PROJECT_A);

            const staleTake = makeTake({ takeId: 'stale-take-a', projectId: PROJECT_A });
            const freshTake = makeTake({ takeId: 'fresh-take-a', projectId: PROJECT_A });

            firstScanA.resolve([staleTake]);
            scanB.resolve([]);
            await Promise.resolve();
            await Promise.resolve();
            expect(recoveredRecordingsStore.value?.takes).toEqual([]);

            secondScanA.resolve([freshTake]);
            await vi.waitFor(() => {
                expect(recoveredRecordingsStore.value).toEqual({
                    projectId: PROJECT_A,
                    takes: [freshTake],
                });
            });
        } finally {
            unsubscribe();
        }
    });

    it('notifies the user and preserves OPFS backup when PCM decoding returns null', async () => {
        const take = makeTake({ projectId: PROJECT_A });
        setSettledProject(PROJECT_A);
        recoveredRecordingsStore.set({ projectId: PROJECT_A, takes: [take] });
        vi.mocked(readRecoveredRecordingPcm).mockResolvedValueOnce(null);

        await expect(recoverCrashedRecording(take.takeId)).resolves.toBe(false);
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('unavailable or currently in use'), 'warning');
        expect(discardRecoverableRecording).not.toHaveBeenCalled();
        expect(recoveredRecordingsStore.value?.takes).toEqual([take]);
    });

    it('refreshes recoverable recordings silently without firing the previous-session toast', async () => {
        const take = makeTake({ takeId: 'partial-preserved', projectId: PROJECT_A });
        setSettledProject(PROJECT_A);
        vi.mocked(listRecoverableRecordings).mockResolvedValue([take]);

        const unsubscribe = initRecoverableRecordingTracking();
        try {
            await vi.waitFor(() => expect(recoveredRecordingsStore.value?.takes).toEqual([take]));
            vi.mocked(notifyUser).mockClear();
            recoveredRecordingsStore.set({ projectId: PROJECT_A, takes: [] });

            await recoveredRecordingsScanState.requestSilentScan?.();
            expect(recoveredRecordingsStore.value).toEqual({ projectId: PROJECT_A, takes: [take] });
            expect(notifyUser).not.toHaveBeenCalled();

            await scanRecoverableRecordings(PROJECT_A, { silent: true });
            expect(notifyUser).not.toHaveBeenCalled();
        } finally {
            unsubscribe();
        }
    });
});
