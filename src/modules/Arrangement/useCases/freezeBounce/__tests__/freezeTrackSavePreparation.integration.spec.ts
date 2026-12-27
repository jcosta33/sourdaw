import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { configureProjectOriginalMediaPort } from '#/app/configureProjectOriginalMediaPort';
import { registerProjectLifecycle } from '#/app/registerProjectLifecycle';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import {
    holdNextNativePreparation,
    installNativePreparationWorker,
    settleNativePreparationWorkers,
} from '#/helpers/__tests__/nativePreparationWorker';
import { Container } from '#/infra/di/Container';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { logger } from '#/infra/logger/appLogger';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import {
    cacheAudioBuffer,
    configureDurableAudioBufferOwnership,
    createAudioEngine,
    registerAudioEngine,
    restoreCachedAudioBuffersFromIdb,
} from '#/modules/AudioEngine/useCases';
import { configureCollaborationAssetOwner } from '#/modules/Collaboration/ports';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { executeAppAction } from '#/modules/Command/useCases';
import { registerCrdtStorageRuntime, resetCrdtProjectAuthority } from '#/modules/CrdtDocument/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import {
    collectDurableOwnedAudioBufferIds,
    getDurableProjectOwnerId,
    getProjectSnapshotKey,
    saveProject,
    setProjectIdentityTransitionDependencies,
} from '#/modules/Project/useCases';
import { getWorkspaceHandlers } from '#/modules/WorkspaceShell/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { isRecord } from '#/utils/structuralEquality';

import { trackStore } from '../../../stores/trackStore';
import { addTrack } from '../../addTrack';
import { setArrangementEventBus } from '../../arrangementEventBus';
import { addClip } from '../../clip/addClip';
import { getArrangementHandlers } from '../../getArrangementHandlers';
import { renameTrack } from '../../renameTrack';
import { renderTrackOffline } from '../renderOffline';

vi.mock('../renderOffline', () => ({ renderTrackOffline: vi.fn() }));

const CREATED_AT = 1_700_000_000_000;
const TRACK_ID = 'freeze-track';
const FREEZE_ID = 'freeze-save-progress';
const CASE_TIMEOUT_MS = 60_000;
const SNAPSHOT_DB = 'sourdaw-projects';
const SNAPSHOT_STORE = 'projects';

type Notification = { message: string; level?: string };

let notifications: Notification[] = [];

function createAudioBuffer(numberOfChannels: number, length: number, sampleRate: number): AudioBuffer {
    const channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
    return {
        copyFromChannel: (destination: Float32Array, channel: number, startInChannel = 0) => {
            destination.set(channels[channel]!.subarray(startInChannel, startInChannel + destination.length));
        },
        copyToChannel: (source: Float32Array, channel: number, startInChannel = 0) => {
            channels[channel]!.set(source, startInChannel);
        },
        duration: length / sampleRate,
        getChannelData: (channel: number) => channels[channel]!,
        length,
        numberOfChannels,
        sampleRate,
    };
}

function renderedBuffer(): AudioBuffer {
    const channel = new Float32Array(4410).fill(0.25);
    return {
        copyFromChannel: vi.fn(),
        copyToChannel: vi.fn(),
        duration: 0.1,
        getChannelData: vi.fn(() => channel),
        sampleRate: 44_100,
        length: 4410,
        numberOfChannels: 1,
    };
}

function openNamedProjectDatabase(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(SNAPSHOT_DB);
        request.onerror = () => reject(request.error ?? new Error('Could not open the saved project database'));
        request.onsuccess = () => resolve(request.result);
    });
}

async function readNamedProjectJson(key: string): Promise<string> {
    const database = await openNamedProjectDatabase();
    try {
        return await new Promise<string>((resolve, reject) => {
            const transaction = database.transaction(SNAPSHOT_STORE, 'readonly');
            const request = transaction.objectStore(SNAPSHOT_STORE).get(key);
            request.onerror = () => reject(request.error ?? new Error('Could not read the saved project snapshot'));
            request.onsuccess = () => {
                if (typeof request.result !== 'string') {
                    reject(new TypeError('Expected a saved named project snapshot'));
                    return;
                }
                resolve(request.result);
            };
        });
    } finally {
        database.close();
    }
}

type SavedTrackView = {
    id: string;
    name: string;
    freezeState: { status: string; renderProgress?: number };
};

type SavedArrangementRow = { id: string; tracks: { tracks: readonly unknown[] } };

type SavedProjectSnapshot = {
    activeArrangementId: string;
    arrangement: { tracks: readonly unknown[] };
    arrangements: readonly SavedArrangementRow[];
};

function parseSavedProject(json: string): SavedProjectSnapshot {
    const raw: unknown = JSON.parse(json);
    if (
        !isRecord(raw) ||
        typeof raw.activeArrangementId !== 'string' ||
        !isRecord(raw.arrangement) ||
        !Array.isArray(raw.arrangement.tracks) ||
        !Array.isArray(raw.arrangements)
    ) {
        throw new TypeError('Expected a saved project snapshot');
    }
    const arrangements = raw.arrangements.map((row): SavedArrangementRow => {
        if (
            !isRecord(row) ||
            typeof row.id !== 'string' ||
            !isRecord(row.tracks) ||
            !Array.isArray(row.tracks.tracks)
        ) {
            throw new TypeError('Expected a saved arrangement snapshot');
        }
        return { id: row.id, tracks: { tracks: row.tracks.tracks } };
    });
    return {
        activeArrangementId: raw.activeArrangementId,
        arrangement: { tracks: raw.arrangement.tracks },
        arrangements,
    };
}

function activeArrangementTracks(saved: SavedProjectSnapshot): readonly unknown[] | undefined {
    return saved.arrangements.find((row) => row.id === saved.activeArrangementId)?.tracks.tracks;
}

function savedTrack(tracks: readonly unknown[], trackId: string): SavedTrackView {
    const track = tracks.find((candidate) => isRecord(candidate) && candidate.id === trackId);
    if (!isRecord(track)) {
        throw new TypeError('Expected the saved track');
    }
    if (typeof track.name !== 'string') {
        throw new TypeError('Expected the saved track name');
    }
    const freezeState = track.freezeState;
    if (!isRecord(freezeState) || typeof freezeState.status !== 'string') {
        throw new TypeError('Expected the saved track freeze status');
    }
    if (freezeState.renderProgress === undefined) {
        return { id: trackId, name: track.name, freezeState: { status: freezeState.status } };
    }
    if (typeof freezeState.renderProgress !== 'number') {
        throw new TypeError('Expected the saved track render progress');
    }
    return {
        id: trackId,
        name: track.name,
        freezeState: { status: freezeState.status, renderProgress: freezeState.renderProgress },
    };
}

function saveProjectRejectionMessages(mock: {
    readonly mock: { readonly calls: readonly (readonly unknown[])[] };
}): string[] {
    return mock.mock.calls
        .map(([error]) => (error instanceof Error ? error.message : String(error)))
        .filter((message) => message.includes('Action handler rejected for action: saveProject'));
}

beforeAll(async () => {
    installNativePreparationWorker();
    vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    localStorage.clear();

    notifications = [];
    injectDependencies(notifyUser, {
        eventBus: {
            emit: vi.fn((_event: string, payload: Notification) => {
                notifications.push(payload);
                return Promise.resolve();
            }),
        },
    });

    const audioEngine = createAudioEngine();
    registerAudioEngine(audioEngine);
    const context = audioEngine.context as AudioContext & { createBuffer: typeof createAudioBuffer };
    context.createBuffer = createAudioBuffer;
    await restoreCachedAudioBuffersFromIdb({ audioContext: context });

    setArrangementEventBus({ emit: vi.fn(() => Promise.resolve()) });
    registerHandlerMap(getArrangementHandlers());
    registerHandlerMap({ saveProject: getWorkspaceHandlers().saveProject });
    registerCrdtStorageRuntime();
    configureCollaborationAssetOwner({ captureOwnerId: getDurableProjectOwnerId });
    configureDurableAudioBufferOwnership(collectDurableOwnedAudioBufferIds);
    setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });

    resetCrdtProjectAuthority('Freeze save progress');
    registerProjectLifecycle();
    registerSupportingServicePorts();
    configureProjectOriginalMediaPort();
    fillActionDispatchRegisteredPorts();

    projectStore.set({
        ...structuredClone(defaultProjectStoreState),
        name: 'Freeze save progress',
        createdAt: CREATED_AT,
        updatedAt: CREATED_AT,
        dirty: true,
        loading: false,
        initialized: true,
    });

    const track = addTrack({ id: TRACK_ID, name: 'Fermenter', kind: 'audio' });
    if (!track) {
        throw new Error('Expected a track for the freeze-save fixture');
    }
    const audioBufferId = cacheAudioBuffer({ buffer: createAudioBuffer(2, 4800, 48_000) });
    const clip = addClip({
        trackId: TRACK_ID,
        name: 'Nine-clip source',
        startBeat: 0,
        endBeat: 4,
        type: 'audio',
        audioBufferId,
    });
    if (!clip) {
        throw new Error('Expected an audio clip for the freeze-save fixture');
    }
});

afterAll(async () => {
    await settleNativePreparationWorkers();
    clearHandlerRegistry();
    Container.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('a save whose preparation overlaps a freeze that is reporting progress', () => {
    it(
        'saves the project without a rejection or failure alert and keeps the take and snapshot coherent',
        async () => {
            const loggerError = vi.spyOn(logger, 'error');
            const renderEntered = Promise.withResolvers<void>();
            const renderRelease = Promise.withResolvers<AudioBuffer>();
            let reportProgress: ((progress: number) => void) | undefined;

            vi.mocked(renderTrackOffline).mockImplementationOnce(async (_track, _startBeat, _endBeat, options) => {
                reportProgress = options?.onProgress;
                options?.onProgress?.(0.25);
                renderEntered.resolve();
                return await renderRelease.promise;
            });

            const freezing = executeAppAction({
                type: 'freezeTrack',
                payload: { trackId: TRACK_ID, freezeId: FREEZE_ID },
            }).then(
                () => 'settled' as const,
                (error: unknown) => error
            );
            await renderEntered.promise;

            const held = holdNextNativePreparation();
            let requested = held.requested;
            let release = held.release;
            const saving = saveProject();

            // The preparation's Worker owns the wait while the running freeze keeps reporting progress.
            for (const progress of [0.5, 0.75, 0.9]) {
                const arrival = await Promise.race([
                    requested.then(() => 'requested' as const),
                    saving.then(() => 'settled' as const),
                ]);
                if (arrival === 'settled') {
                    break;
                }
                reportProgress?.(progress);
                const next = holdNextNativePreparation();
                const nextRequested = next.requested;
                release();
                requested = nextRequested;
                release = next.release;
            }

            expect(await saving).toBe(true);
            // The loop armed one more hold for a retry the repaired save did not need.
            await settleNativePreparationWorkers();
            expect(saveProjectRejectionMessages(loggerError)).toEqual([]);
            expect(notifications.filter((note) => note.level === 'error')).toEqual([]);

            const snapshotKey = getProjectSnapshotKey(CREATED_AT);
            const midFreeze = parseSavedProject(await readNamedProjectJson(snapshotKey));
            const midFreezeTrack = savedTrack(midFreeze.arrangement.tracks, TRACK_ID);
            expect(midFreezeTrack.freezeState.status).toBe('freezing');
            // The top-level live arrangement and the saved active arrangement are one snapshot.
            expect(midFreeze.arrangement.tracks).toEqual(activeArrangementTracks(midFreeze));

            renderRelease.resolve(renderedBuffer());
            expect(await freezing).toBe('settled');

            const finished = trackStore.value?.tracks.find((track) => track.id === TRACK_ID);
            expect(finished?.frozen).toBe(true);
            expect(finished?.frozenBufferId).toBe(FREEZE_ID);
            expect(finished?.freezeState).toMatchObject({ status: 'frozen', frozenBufferId: FREEZE_ID });

            expect(await saveProject()).toBe(true);
            expect(saveProjectRejectionMessages(loggerError)).toEqual([]);
            expect(notifications.filter((note) => note.level === 'error')).toEqual([]);

            const savedAfterFreeze = parseSavedProject(await readNamedProjectJson(snapshotKey));
            const savedFrozenTrack = savedTrack(savedAfterFreeze.arrangement.tracks, TRACK_ID);
            expect(savedFrozenTrack.freezeState.status).toBe('frozen');
            expect(savedFrozenTrack.freezeState.renderProgress).toBeUndefined();
            expect(savedAfterFreeze.arrangement.tracks).toEqual(activeArrangementTracks(savedAfterFreeze));
            loggerError.mockRestore();
        },
        CASE_TIMEOUT_MS
    );

    it(
        'still stales the preparation for a genuine track edit during the freeze and saves the edit',
        async () => {
            await executeAppAction({ type: 'unfreezeTrack', payload: { trackId: TRACK_ID } });
            const loggerError = vi.spyOn(logger, 'error');
            const renderEntered = Promise.withResolvers<void>();
            const renderRelease = Promise.withResolvers<AudioBuffer>();
            let reportProgress: ((progress: number) => void) | undefined;

            vi.mocked(renderTrackOffline).mockImplementationOnce(async (_track, _startBeat, _endBeat, options) => {
                reportProgress = options?.onProgress;
                options?.onProgress?.(0.25);
                renderEntered.resolve();
                return await renderRelease.promise;
            });

            const freezing = executeAppAction({
                type: 'freezeTrack',
                payload: { trackId: TRACK_ID, freezeId: `${FREEZE_ID}-edited` },
            }).then(
                () => 'settled' as const,
                (error: unknown) => error
            );
            await renderEntered.promise;

            const held = holdNextNativePreparation();
            const saving = saveProject();
            await held.requested;
            reportProgress?.(0.5);
            const retry = holdNextNativePreparation();
            renameTrack(TRACK_ID, 'Renamed during the freeze');
            held.release();
            await retry.requested;
            retry.release();

            expect(await saving).toBe(true);
            // The rename is not progress: the first preparation goes stale and the retry saves the edit.
            expect(saveProjectRejectionMessages(loggerError)).toEqual([]);
            expect(notifications.filter((note) => note.level === 'error')).toEqual([]);

            const snapshotKey = getProjectSnapshotKey(CREATED_AT);
            const saved = parseSavedProject(await readNamedProjectJson(snapshotKey));
            expect(savedTrack(saved.arrangement.tracks, TRACK_ID).name).toBe('Renamed during the freeze');
            expect(saved.arrangement.tracks).toEqual(activeArrangementTracks(saved));

            renderRelease.resolve(renderedBuffer());
            expect(await freezing).toBe('settled');
            const finished = trackStore.value?.tracks.find((track) => track.id === TRACK_ID);
            expect(finished?.name).toBe('Renamed during the freeze');
            expect(finished?.freezeState).toMatchObject({
                status: 'frozen',
                frozenBufferId: `${FREEZE_ID}-edited`,
            });
            loggerError.mockRestore();
        },
        CASE_TIMEOUT_MS
    );
});
