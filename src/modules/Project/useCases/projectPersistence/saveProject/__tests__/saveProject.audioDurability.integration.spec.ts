import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    installNativePreparationWorker,
    settleNativePreparationWorkers,
} from '#/helpers/__tests__/nativePreparationWorker';
import { Container } from '#/infra/di/Container';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { installMultiDatabaseIndexedDb, releaseHeldIndexedDbWrites } from './multiDatabaseIndexedDb';
import { awaitBeforeSettlement, createIsolatedCaseRunner } from './saveIntegrationCaseScope';

import type { ProjectData } from '../../../../models/ProjectData';

const CREATED_AT = 1_700_000_000_000;
const IMPORTED_CREATED_AT = CREATED_AT + 100;
const PCM_SOURCE = new Float32Array([0, 1, -1, 0]);
// PCM16 codes normalize by 32768, so a source at ±1 decodes as ±32767 / 32768.
const PCM = new Float32Array([0, 0x7fff / 0x8000, -0x7fff / 0x8000, 0]);
const IMPORTED_SOURCE_PCM = new Float32Array([0.8]);
const PREVIOUS_PCM = new Float32Array([0.2]);
const IMPORTED_BUFFER_ID = 'imported-replacement';
const MODULE_LOAD_TIMEOUT_MS = 180_000;

function makeMonoWave(samples: Float32Array, sampleRate = 48_000): File {
    const bytesPerSample = Int16Array.BYTES_PER_ELEMENT;
    const bytes = new ArrayBuffer(44 + samples.length * bytesPerSample);
    const view = new DataView(bytes);
    const writeAscii = (offset: number, value: string): void => {
        for (let index = 0; index < value.length; index++) {
            view.setUint8(offset + index, value.charCodeAt(index));
        }
    };
    writeAscii(0, 'RIFF');
    view.setUint32(4, bytes.byteLength - 8, true);
    writeAscii(8, 'WAVE');
    writeAscii(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * bytesPerSample, true);
    view.setUint16(32, bytesPerSample, true);
    view.setUint16(34, 16, true);
    writeAscii(36, 'data');
    view.setUint32(40, samples.length * bytesPerSample, true);
    for (let index = 0; index < samples.length; index++) {
        view.setInt16(44 + index * bytesPerSample, Math.round(samples[index]! * 0x7fff), true);
    }
    const file = new File([bytes], 'durability.wav', { type: 'audio/wav' });
    Object.defineProperty(file, 'arrayBuffer', {
        value: () => Promise.resolve(bytes.slice(0)),
    });
    return file;
}

function decodeMonoWave(bytes: ArrayBuffer): AudioBuffer {
    const view = new DataView(bytes);
    const sampleRate = view.getUint32(24, true);
    const sampleCount = view.getUint32(40, true) / Int16Array.BYTES_PER_ELEMENT;
    const channel = new Float32Array(sampleCount);
    for (let index = 0; index < sampleCount; index++) {
        channel[index] = view.getInt16(44 + index * Int16Array.BYTES_PER_ELEMENT, true) / 0x8000;
    }
    return {
        copyFromChannel: (destination: Float32Array, _channelNumber: number, startInChannel = 0) => {
            destination.set(channel.subarray(startInChannel, startInChannel + destination.length));
        },
        copyToChannel: (source: Float32Array, _channelNumber: number, startInChannel = 0) => {
            channel.set(source, startInChannel);
        },
        duration: sampleCount / sampleRate,
        getChannelData: () => channel,
        length: sampleCount,
        numberOfChannels: 1,
        sampleRate,
    };
}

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

function readStoredFirstSample(value: unknown): number | undefined {
    if (value === null || typeof value !== 'object') {
        return undefined;
    }
    const channelData = Reflect.get(value, 'channelData');
    if (!Array.isArray(channelData) || channelData[0] === null || typeof channelData[0] !== 'object') {
        return undefined;
    }
    const sample = Reflect.get(channelData[0], '0');
    return typeof sample === 'number' ? sample : undefined;
}

function encodeFloat32(values: Float32Array): string {
    const bytes = new Uint8Array(values.buffer, values.byteOffset, values.byteLength);
    let binary = '';
    for (const byte of bytes) {
        binary += String.fromCharCode(byte);
    }
    return btoa(binary);
}

function loadProjectModules() {
    return Promise.all([
        import('../../fileIO/buildProjectData'),
        import('#/modules/WorkspaceShell/useCases'),
        import('#/modules/AudioEngine/useCases'),
        import('#/modules/AudioEngine/stores'),
        import('#/modules/Arrangement/useCases'),
        Promise.all([
            import('../../durableOwnership/collectDurableOwnedAudioBufferIds'),
            import('../../../getDurableProjectOwnerId'),
            import('../../getProjectSnapshotKey'),
            import('../../../recentProjects/loadRecentProject'),
            import('../renameProject'),
            import('../saveProject'),
            import('../../projectIdentityTransitionDependencies'),
        ]).then(
            ([
                { collectDurableOwnedAudioBufferIds },
                { getDurableProjectOwnerId },
                { getProjectSnapshotKey },
                { loadRecentProject },
                { renameProject },
                { saveProject },
                { setProjectIdentityTransitionDependencies },
            ]) => ({
                collectDurableOwnedAudioBufferIds,
                getDurableProjectOwnerId,
                getProjectSnapshotKey,
                loadRecentProject,
                renameProject,
                saveProject,
                setProjectIdentityTransitionDependencies,
            })
        ),
        import('../../../../stores/projectStore'),
        import('#/modules/Arrangement/stores'),
        import('#/modules/CrdtDocument/useCases'),
        import('../../helpers/resetModuleStoresToDefault'),
        import('../../../createFreshProjectMetadata'),
        import('#/modules/Collaboration/ports'),
        import('#/infra/storage/withProjectAudioStorageLock'),
        import('#/app/registerProjectLifecycle'),
        import('#/app/registerDeviceEnginePorts'),
        import('#/app/registerSupportingServicePorts'),
        import('#/app/configureProjectOriginalMediaPort'),
        import('#/app/__tests__/fillCommandRegisteredPorts'),
        import('#/app/__tests__/fillCrdtDocumentRegisteredPorts'),
        import('#/app/__tests__/fillTransportRegisteredPorts'),
    ]);
}

describe('saveProject audio durability integration', () => {
    const { runIsolatedCase, settleActiveCase } = createIsolatedCaseRunner();
    let indexedDb: ReturnType<typeof installMultiDatabaseIndexedDb>;
    let indexedDbFactory: IDBFactory;

    // The cold load took 31 s on a loaded Mac, longer than the case may (#9045).
    beforeAll(async () => {
        // Some modules read these as they load and keep the result: project storage keeps its database handle.
        indexedDb = installMultiDatabaseIndexedDb();
        indexedDbFactory = indexedDB;
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        await loadProjectModules();
    }, MODULE_LOAD_TIMEOUT_MS);

    beforeEach(() => {
        vi.stubGlobal('indexedDB', indexedDbFactory);
        installNativePreparationWorker();
        clearHandlerRegistry();
        localStorage.clear();
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        injectDependencies(notifyUser, { eventBus: { emit: vi.fn(() => Promise.resolve()) } });
    });

    afterEach(async () => {
        try {
            await settleActiveCase(async () => {
                releaseHeldIndexedDbWrites();
                await settleNativePreparationWorkers();
            });
        } finally {
            const { stopActiveAutoSave } = await import('../../helpers/stopActiveAutoSave');
            stopActiveAutoSave();
            clearHandlerRegistry();
            Container.clear();
            vi.restoreAllMocks();
            vi.unstubAllGlobals();
        }
    }, 20_000);

    it(
        'refuses failed PCM writes, retries exact sources, and reopens both save paths',
        () =>
            runIsolatedCase(async (scope) => {
                const [
                    buildProjectDataModule,
                    { getWorkspaceHandlers },
                    {
                        clearRuntimeCachedAudioBuffers,
                        configureDurableAudioBufferOwnership,
                        getCachedAudioBuffer,
                        readAudioEngine,
                        restoreCachedAudioBuffersFromIdb,
                    },
                    { audioBufferCache },
                    { getArrangementHandlers, importAudioFile, renameTrack, setArrangementEventBus },
                    project,
                    { projectStore },
                    { trackStore },
                    { captureProjectRevision, registerCrdtStorageRuntime, resetCrdtProjectAuthority },
                    { resetModuleStoresToDefault },
                    { createFreshProjectMetadata },
                    { configureCollaborationAssetOwner },
                    { withProjectAudioStorageLock },
                    { registerProjectLifecycle },
                    { registerDeviceEnginePorts },
                    { registerSupportingServicePorts },
                    { configureProjectOriginalMediaPort },
                    { fillCommandRegisteredPorts },
                    { fillCrdtDocumentRegisteredPorts },
                    { fillTransportRegisteredPorts },
                ] = await loadProjectModules();
                scope.throwIfAborted();
                const realBuildProjectData = buildProjectDataModule.buildProjectData;
                let queuedSnapshotEdit: (() => void) | undefined;
                vi.spyOn(buildProjectDataModule, 'buildProjectData').mockImplementation((...args) => {
                    const built = realBuildProjectData(...args);
                    const edit = queuedSnapshotEdit;
                    if (edit) {
                        queuedSnapshotEdit = undefined;
                        queueMicrotask(edit);
                    }
                    return built;
                });
                registerDeviceEnginePorts();
                const context = readAudioEngine().context as AudioContext & {
                    createBuffer: typeof createAudioBuffer;
                    decodeAudioData: (bytes: ArrayBuffer) => Promise<AudioBuffer>;
                };
                context.createBuffer = createAudioBuffer;
                context.decodeAudioData = (bytes) => Promise.resolve(decodeMonoWave(bytes));
                await restoreCachedAudioBuffersFromIdb({ audioContext: context });
                scope.throwIfAborted();
                setArrangementEventBus({ emit: vi.fn(() => Promise.resolve()) });
                registerHandlerMap(getArrangementHandlers());
                registerHandlerMap({ saveProject: getWorkspaceHandlers().saveProject });

                registerCrdtStorageRuntime();
                configureCollaborationAssetOwner({ captureOwnerId: project.getDurableProjectOwnerId });
                configureDurableAudioBufferOwnership(project.collectDurableOwnedAudioBufferIds);
                project.setProjectIdentityTransitionDependencies({
                    leaveCollaborationSession: () => Promise.resolve(),
                });
                resetCrdtProjectAuthority('Durability');
                registerProjectLifecycle();
                registerSupportingServicePorts();
                configureProjectOriginalMediaPort();
                fillCommandRegisteredPorts();
                fillCrdtDocumentRegisteredPorts();
                fillTransportRegisteredPorts();
                resetModuleStoresToDefault();
                projectStore.set({
                    ...createFreshProjectMetadata({
                        name: 'Durability',
                        loading: false,
                        initialized: true,
                    }),
                    createdAt: CREATED_AT,
                    updatedAt: CREATED_AT,
                    dirty: true,
                });

                indexedDb.pauseAudioWriteSettlements();
                await importAudioFile(makeMonoWave(PCM_SOURCE), { shouldContinue: () => true });
                scope.throwIfAborted();

                const importedClip = trackStore.value?.tracks.flatMap((track) => track.clips)[0];
                expect(importedClip).toBeDefined();
                await awaitBeforeSettlement(
                    indexedDb.audioWriteSettlementPending(),
                    scope.track(withProjectAudioStorageLock(() => Promise.resolve())),
                    'audio storage settled without leaving an audio write pending',
                    scope.signal
                );
                expect(indexedDb.pendingAudioWriteSettlements()).toBe(1);
                indexedDb.abortAudioWrites();
                indexedDb.releaseNextAudioWriteSettlement();
                await awaitBeforeSettlement(
                    indexedDb.audioWriteRejected(),
                    scope.track(withProjectAudioStorageLock(() => Promise.resolve())),
                    'audio storage settled without rejecting the audio write',
                    scope.signal
                );
                expect(indexedDb.rejectedAudioWriteCount()).toBe(1);
                indexedDb.resumeAudioWriteSettlements();

                const bufferId = importedClip?.audioBufferId;
                if (!bufferId) {
                    throw new Error('expected the real import path to publish an audio clip');
                }
                const saved = await project.saveProject();
                scope.throwIfAborted();
                const dirtyAfterSave = projectStore.value?.dirty;
                const workingSamples = getCachedAudioBuffer({ bufferId })?.getChannelData(0);

                expect(indexedDb.get('sourdaw-audio', 'buffers', bufferId)).toBeUndefined();
                expect(saved).toBe(false);
                expect(dirtyAfterSave).toBe(true);
                expect(workingSamples).toEqual(PCM);
                expect(workingSamples?.[1]).toBe(0x7fff / 0x8000);

                indexedDb.allowAudioWrites();
                const importedTrack = trackStore.value?.tracks.find((track) =>
                    track.clips.some((clip) => clip.id === importedClip?.id)
                );
                if (!importedTrack) {
                    throw new Error('expected the imported clip to belong to a live track');
                }
                const queuedTrackName = 'Edited after snapshot construction';
                queuedSnapshotEdit = () => renameTrack(importedTrack.id, queuedTrackName);
                expect(await project.saveProject()).toBe(false);
                expect(projectStore.value?.dirty).toBe(true);
                expect(trackStore.value?.tracks.find((track) => track.id === importedTrack.id)?.name).toBe(
                    queuedTrackName
                );
                expect(
                    indexedDb.get('sourdaw-projects', 'projects', project.getProjectSnapshotKey(CREATED_AT))
                ).toBeUndefined();

                expect(await project.saveProject()).toBe(true);
                expect(projectStore.value?.dirty).toBe(false);
                expect(indexedDb.get('sourdaw-audio', 'buffers', bufferId)).toBeDefined();

                audioBufferCache.remove(bufferId);
                await withProjectAudioStorageLock(async () => undefined);
                const protectedDurability = await audioBufferCache.ensureDurable([bufferId]);
                expect(protectedDurability.status).toBe('durable');
                if (protectedDurability.status === 'durable') {
                    protectedDurability.release();
                }
                expect(await project.saveProject()).toBe(true);
                expect(indexedDb.get('sourdaw-audio', 'buffers', bufferId)).toBeDefined();

                const pendingFrames = new Map<number, FrameRequestCallback>();
                let nextFrameId = 1;
                vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback): number => {
                    const frameId = nextFrameId++;
                    pendingFrames.set(frameId, callback);
                    return frameId;
                });
                vi.stubGlobal('cancelAnimationFrame', (frameId: number): void => {
                    pendingFrames.delete(frameId);
                });
                scope.throwIfAborted();
                scope.onCancel(() => {
                    indexedDb.resumeNamedProjectWriteSettlements();
                    indexedDb.releaseNextNamedProjectWriteSettlement();
                });
                indexedDb.pauseNamedProjectWriteSettlements();
                const savingBeforeRename = scope.track(project.saveProject());
                await awaitBeforeSettlement(
                    indexedDb.namedProjectWriteSettlementPending(),
                    savingBeforeRename,
                    'the save settled without leaving a named-project write pending',
                    scope.signal
                );
                expect(indexedDb.pendingNamedProjectWriteSettlements()).toBe(1);

                const revisionBeforeRename = captureProjectRevision();
                project.renameProject('Renamed during save');
                expect(projectStore.value?.name).toBe('Renamed during save');
                expect(captureProjectRevision()).toBe(revisionBeforeRename);
                expect(pendingFrames.size).toBeGreaterThan(0);

                indexedDb.releaseNextNamedProjectWriteSettlement();
                const saveBeforeRename = await savingBeforeRename;
                scope.throwIfAborted();
                const dirtyAfterRename = projectStore.value?.dirty;
                const staleJson = indexedDb.get(
                    'sourdaw-projects',
                    'projects',
                    project.getProjectSnapshotKey(CREATED_AT)
                );
                flushAutomergeStorageWrites();

                expect(saveBeforeRename).toBe(false);
                expect(dirtyAfterRename).toBe(true);
                expect(
                    typeof staleJson === 'string' ? (JSON.parse(staleJson) as ProjectData).meta.name : undefined
                ).toBe('Durability');

                indexedDb.resumeNamedProjectWriteSettlements();
                expect(await project.saveProject()).toBe(true);
                expect(projectStore.value?.dirty).toBe(false);

                await clearRuntimeCachedAudioBuffers();
                resetCrdtProjectAuthority('Blank project');
                resetModuleStoresToDefault();
                projectStore.set({
                    ...createFreshProjectMetadata({
                        name: 'Blank project',
                        loading: false,
                        initialized: true,
                    }),
                    createdAt: CREATED_AT + 1,
                    updatedAt: CREATED_AT + 1,
                    dirty: false,
                });
                expect(getCachedAudioBuffer({ bufferId })).toBeNull();
                expect(trackStore.value?.tracks).toEqual([]);

                await expect(project.loadRecentProject(project.getProjectSnapshotKey(CREATED_AT))).resolves.toBe(
                    'committed'
                );
                scope.throwIfAborted();
                const reopenedClip = trackStore.value?.tracks.flatMap((track) => track.clips)[0];
                expect(reopenedClip?.audioBufferId).toBe(bufferId);
                expect(getCachedAudioBuffer({ bufferId })?.getChannelData(0)).toEqual(PCM);
                expect(projectStore.value).toMatchObject({
                    createdAt: CREATED_AT,
                    dirty: false,
                    name: 'Renamed during save',
                });

                const savedJson = indexedDb.get(
                    'sourdaw-projects',
                    'projects',
                    project.getProjectSnapshotKey(CREATED_AT)
                );
                if (typeof savedJson !== 'string') {
                    throw new TypeError('expected the first real save to provide a current-format project snapshot');
                }
                const importedProject = JSON.parse(savedJson) as ProjectData;
                const sourceTrack = importedProject.arrangement.tracks[0];
                const sourceClip = sourceTrack?.clips[0];
                if (!sourceTrack || !sourceClip) {
                    throw new Error('expected the first saved project to provide a valid audio track fixture');
                }
                importedProject.meta = {
                    ...importedProject.meta,
                    name: 'Imported replacement',
                    createdAt: IMPORTED_CREATED_AT,
                    updatedAt: IMPORTED_CREATED_AT,
                };
                importedProject.arrangement = {
                    tracks: [
                        {
                            ...sourceTrack,
                            clips: [
                                {
                                    ...sourceClip,
                                    bufferId: IMPORTED_BUFFER_ID,
                                },
                            ],
                        },
                    ],
                };
                importedProject.arrangements = undefined;
                importedProject.activeArrangementId = undefined;
                importedProject.audioBuffers = {
                    [IMPORTED_BUFFER_ID]: {
                        sampleRate: 48_000,
                        numberOfChannels: 1,
                        channelData: [encodeFloat32(IMPORTED_SOURCE_PCM)],
                    },
                };
                const importedProjectKey = project.getProjectSnapshotKey(IMPORTED_CREATED_AT);
                indexedDb.seed('sourdaw-projects', 'projects', importedProjectKey, JSON.stringify(importedProject));
                indexedDb.seed('sourdaw-audio', 'buffers', IMPORTED_BUFFER_ID, {
                    sampleRate: 48_000,
                    numberOfChannels: 1,
                    channelData: [PREVIOUS_PCM],
                    lastAccessed: 1,
                    sizeInBytes: PREVIOUS_PCM.byteLength,
                });
                indexedDb.seed('sourdaw-audio', 'bufferMeta', IMPORTED_BUFFER_ID, {
                    lastAccessed: 1,
                    sizeInBytes: PREVIOUS_PCM.byteLength,
                });

                indexedDb.abortAudioWrites();
                await expect(project.loadRecentProject(importedProjectKey)).resolves.toBe('committed');
                scope.throwIfAborted();
                expect(getCachedAudioBuffer({ bufferId: IMPORTED_BUFFER_ID })?.getChannelData(0)).toEqual(
                    IMPORTED_SOURCE_PCM
                );
                expect(
                    readStoredFirstSample(indexedDb.get('sourdaw-audio', 'buffers', IMPORTED_BUFFER_ID))
                ).toBeCloseTo(0.2);

                expect(await project.saveProject()).toBe(false);
                expect(projectStore.value?.dirty).toBe(true);
                expect(
                    readStoredFirstSample(indexedDb.get('sourdaw-audio', 'buffers', IMPORTED_BUFFER_ID))
                ).toBeCloseTo(0.2);

                indexedDb.allowAudioWrites();
                const metadataOnlyProject = structuredClone(importedProject);
                delete metadataOnlyProject.audioBuffers;
                metadataOnlyProject.meta = {
                    ...metadataOnlyProject.meta,
                    name: 'Retained metadata-only project',
                    createdAt: IMPORTED_CREATED_AT + 50,
                    updatedAt: IMPORTED_CREATED_AT + 50,
                };
                const metadataOnlyKey = project.getProjectSnapshotKey(metadataOnlyProject.meta.createdAt);
                indexedDb.seed('sourdaw-projects', 'projects', metadataOnlyKey, JSON.stringify(metadataOnlyProject));

                await expect(project.loadRecentProject(metadataOnlyKey)).resolves.toBe('committed');
                scope.throwIfAborted();
                expect(getCachedAudioBuffer({ bufferId: IMPORTED_BUFFER_ID })?.getChannelData(0)).toEqual(
                    IMPORTED_SOURCE_PCM
                );
                expect(
                    readStoredFirstSample(indexedDb.get('sourdaw-audio', 'buffers', IMPORTED_BUFFER_ID))
                ).toBeCloseTo(0.2);

                expect(await project.saveProject()).toBe(true);
                expect(projectStore.value?.dirty).toBe(false);
                expect(
                    readStoredFirstSample(indexedDb.get('sourdaw-audio', 'buffers', IMPORTED_BUFFER_ID))
                ).toBeCloseTo(0.8);
                const retriedSavedJson = indexedDb.get('sourdaw-projects', 'projects', metadataOnlyKey);
                if (typeof retriedSavedJson !== 'string') {
                    throw new TypeError('expected the successful retry to persist the metadata-only project snapshot');
                }
                expect((JSON.parse(retriedSavedJson) as ProjectData).audioBuffers).toBeUndefined();

                await clearRuntimeCachedAudioBuffers();
                resetCrdtProjectAuthority('Second blank project');
                resetModuleStoresToDefault();
                projectStore.set({
                    ...createFreshProjectMetadata({
                        name: 'Second blank project',
                        loading: false,
                        initialized: true,
                    }),
                    createdAt: IMPORTED_CREATED_AT + 1,
                    updatedAt: IMPORTED_CREATED_AT + 1,
                    dirty: false,
                });
                expect(getCachedAudioBuffer({ bufferId: IMPORTED_BUFFER_ID })).toBeNull();
                await expect(project.loadRecentProject(metadataOnlyKey)).resolves.toBe('committed');
                scope.throwIfAborted();
                const reopenedImportedClip = trackStore.value?.tracks.flatMap((track) => track.clips)[0];
                expect(reopenedImportedClip?.audioBufferId).toBe(IMPORTED_BUFFER_ID);
                expect(getCachedAudioBuffer({ bufferId: IMPORTED_BUFFER_ID })?.getChannelData(0)).toEqual(
                    IMPORTED_SOURCE_PCM
                );
            }),
        20_000
    );
    it(
        'opens a named project and reports only its missing committed Loop Station PCM',
        () =>
            runIsolatedCase(async (scope) => {
                const [
                    { buildProjectData },
                    { getWorkspaceHandlers },
                    { getCachedAudioBuffer, readAudioEngine, restoreCachedAudioBuffersFromIdb },
                    ,
                    { getArrangementHandlers, importAudioFile, setArrangementEventBus },
                    project,
                    { projectStore },
                    { trackStore },
                    { registerCrdtStorageRuntime, resetCrdtProjectAuthority },
                    { resetModuleStoresToDefault },
                    { createFreshProjectMetadata },
                    { configureCollaborationAssetOwner },
                    ,
                    { registerProjectLifecycle },
                    { registerDeviceEnginePorts },
                    { registerSupportingServicePorts },
                    { configureProjectOriginalMediaPort },
                    { fillCommandRegisteredPorts },
                    { fillCrdtDocumentRegisteredPorts },
                    { fillTransportRegisteredPorts },
                ] = await loadProjectModules();
                const { committedLoopStationStore, loopStationStore } =
                    await import('#/modules/SessionLauncher/stores');
                const { getSessionLauncherHandlers } = await import('#/modules/SessionLauncher/useCases');
                const { executeAppAction } = await import('#/modules/Command/useCases');
                const { initMissingMediaTracking } = await import('../../helpers/initMissingMediaTracking');
                const { missingMediaStore } = await import('../../../../stores/missingMediaStore');
                const emitNotification = vi.fn((event: string, payload: unknown) => {
                    if (event === 'ui.confirm') {
                        if (
                            typeof payload !== 'object' ||
                            payload === null ||
                            !('resolve' in payload) ||
                            typeof payload.resolve !== 'function'
                        ) {
                            throw new Error('expected the real confirmation to supply its UI resolver');
                        }
                        payload.resolve(true);
                    }
                    return Promise.resolve();
                });
                injectDependencies(notifyUser, { eventBus: { emit: emitNotification } });
                scope.throwIfAborted();

                registerDeviceEnginePorts();
                const context = readAudioEngine().context;
                context.createBuffer = createAudioBuffer;
                context.decodeAudioData = (bytes) => Promise.resolve(decodeMonoWave(bytes));
                await restoreCachedAudioBuffersFromIdb({ audioContext: context });
                scope.throwIfAborted();
                setArrangementEventBus({ emit: vi.fn(() => Promise.resolve()) });
                registerHandlerMap(getArrangementHandlers());
                registerHandlerMap({ saveProject: getWorkspaceHandlers().saveProject });
                registerCrdtStorageRuntime();
                configureCollaborationAssetOwner({ captureOwnerId: project.getDurableProjectOwnerId });
                project.setProjectIdentityTransitionDependencies({
                    leaveCollaborationSession: () => Promise.resolve(),
                });
                resetCrdtProjectAuthority('Loop Station source');
                registerProjectLifecycle();
                registerSupportingServicePorts();
                configureProjectOriginalMediaPort();
                fillCommandRegisteredPorts();
                fillCrdtDocumentRegisteredPorts();
                fillTransportRegisteredPorts();
                resetModuleStoresToDefault();
                projectStore.set({
                    ...createFreshProjectMetadata({
                        name: 'Loop Station source',
                        loading: false,
                        initialized: true,
                    }),
                    createdAt: CREATED_AT + 200,
                    updatedAt: CREATED_AT + 200,
                    dirty: false,
                });

                await importAudioFile(makeMonoWave(PCM_SOURCE), { shouldContinue: () => true });
                scope.throwIfAborted();
                const sourceTrack = trackStore.value?.tracks[0];
                const healthyBufferId = sourceTrack?.clips[0]?.audioBufferId;
                const built = await buildProjectData({ includeAudioBuffers: true });
                if (!sourceTrack || !healthyBufferId || !built) {
                    throw new Error('expected a real imported track and project snapshot');
                }
                const incoming = structuredClone(built.data);
                incoming.meta = {
                    ...incoming.meta,
                    name: 'Reopened Loop Station',
                    createdAt: CREATED_AT + 201,
                    updatedAt: CREATED_AT + 201,
                };
                incoming.loopStation = {
                    slots: [
                        {
                            id: 'missing-loop-slot',
                            trackId: sourceTrack.id,
                            row: 2,
                            column: 0,
                            lengthBeats: 8,
                            audioBufferId: 'absent-committed-loop',
                            layers: [
                                {
                                    id: 'absent-committed-loop',
                                    layerIndex: 0,
                                    recordedAt: new Date(CREATED_AT).toISOString(),
                                    muted: false,
                                    volume: 0.7,
                                },
                            ],
                            volume: 0.6,
                            quantize: true,
                            fadeBeats: 0.25,
                        },
                        {
                            id: 'healthy-loop-slot',
                            trackId: sourceTrack.id,
                            row: 0,
                            column: 0,
                            lengthBeats: 4,
                            audioBufferId: healthyBufferId,
                            layers: [
                                {
                                    id: healthyBufferId,
                                    layerIndex: 0,
                                    recordedAt: new Date(CREATED_AT + 1).toISOString(),
                                    muted: true,
                                    volume: 0.9,
                                },
                            ],
                            volume: 0.8,
                            quantize: false,
                            fadeBeats: 0,
                        },
                    ],
                };
                const key = project.getProjectSnapshotKey(incoming.meta.createdAt);
                indexedDb.seed('sourdaw-projects', 'projects', key, JSON.stringify(incoming));
                emitNotification.mockClear();

                await expect(project.loadRecentProject(key)).resolves.toBe('committed');
                scope.throwIfAborted();
                expect(projectStore.value).toMatchObject({
                    name: incoming.meta.name,
                    createdAt: incoming.meta.createdAt,
                    dirty: false,
                });
                expect(loopStationStore.value?.slots).toMatchObject(incoming.loopStation.slots);
                expect(getCachedAudioBuffer({ bufferId: healthyBufferId })?.getChannelData(0)).toEqual(PCM);
                expect(getCachedAudioBuffer({ bufferId: 'absent-committed-loop' })).toBeNull();
                expect(missingMediaStore.value?.items).toEqual([
                    {
                        kind: 'loopStationSlot',
                        slotId: 'missing-loop-slot',
                        trackId: sourceTrack.id,
                        trackName: sourceTrack.name,
                        label: 'Loop Station slot 3',
                        bufferId: 'absent-committed-loop',
                    },
                ]);
                expect(emitNotification).toHaveBeenCalledWith('ui.notify', {
                    message: expect.stringContaining(`Loop Station slot 3 (${sourceTrack.name})`),
                    level: 'warning',
                    action: undefined,
                });

                const imported = structuredClone(incoming);
                imported.meta = {
                    ...imported.meta,
                    name: 'Imported Loop Station',
                    createdAt: CREATED_AT + 202,
                    updatedAt: CREATED_AT + 202,
                };
                const json = JSON.stringify(imported);
                const bytes = new TextEncoder().encode(json);
                const file = new File([json], 'loop-station.sourdaw');
                Object.defineProperty(file, 'text', { value: () => Promise.resolve(json) });
                Object.defineProperty(file, 'slice', {
                    value: (start = 0, end = bytes.length) => {
                        const section = bytes.slice(start, end);
                        const blob = new Blob([section]);
                        Object.defineProperty(blob, 'arrayBuffer', {
                            value: () => Promise.resolve(section.buffer),
                        });
                        return blob;
                    },
                });
                const fileDialog = await import('../../../fileDialog');
                vi.spyOn(fileDialog, 'pickFiles').mockResolvedValue([file]);
                const { pickAndImportProjectFile } = await import('../../fileIO/pickAndImportProjectFile');
                emitNotification.mockClear();
                await expect(pickAndImportProjectFile()).resolves.toBe(true);
                scope.throwIfAborted();
                const confirmations = emitNotification.mock.calls.filter(([event]) => event === 'ui.confirm');
                expect(confirmations).toEqual([
                    [
                        'ui.confirm',
                        expect.objectContaining({
                            title: 'Leave “Reopened Loop Station” without saving?',
                            confirmLabel: 'Don’t save',
                            cancelLabel: 'Cancel',
                            variant: 'danger',
                        }),
                    ],
                ]);
                expect(projectStore.value?.name).toBe(imported.meta.name);
                expect(loopStationStore.value?.slots).toMatchObject(incoming.loopStation.slots);
                expect(missingMediaStore.value?.items).toEqual([
                    {
                        kind: 'loopStationSlot',
                        slotId: 'missing-loop-slot',
                        trackId: sourceTrack.id,
                        trackName: sourceTrack.name,
                        label: 'Loop Station slot 3',
                        bufferId: 'absent-committed-loop',
                    },
                ]);
                expect(emitNotification).toHaveBeenCalledWith('ui.notify', {
                    message: expect.stringContaining(`Loop Station slot 3 (${sourceTrack.name})`),
                    level: 'warning',
                    action: undefined,
                });
                expect(getCachedAudioBuffer({ bufferId: healthyBufferId })?.getChannelData(0)).toEqual(PCM);

                const mixed = structuredClone(incoming);
                mixed.meta = {
                    ...mixed.meta,
                    name: 'Loop Station with unrelated missing clip',
                    createdAt: CREATED_AT + 204,
                    updatedAt: CREATED_AT + 204,
                };
                mixed.arrangements = undefined;
                mixed.activeArrangementId = undefined;
                const unrelatedClip = mixed.arrangement.tracks[0]?.clips[0];
                if (!unrelatedClip) {
                    throw new Error('expected the imported snapshot to retain its audio clip');
                }
                unrelatedClip.bufferId = 'unrelated-missing-clip';
                const mixedKey = project.getProjectSnapshotKey(mixed.meta.createdAt);
                indexedDb.seed('sourdaw-projects', 'projects', mixedKey, JSON.stringify(mixed));
                await expect(project.loadRecentProject(mixedKey)).resolves.toBe('committed');
                scope.throwIfAborted();
                const unrelatedRow = {
                    kind: 'clip',
                    clipId: unrelatedClip.id,
                    bufferId: 'unrelated-missing-clip',
                    label: unrelatedClip.name,
                    trackId: sourceTrack.id,
                    trackName: sourceTrack.name,
                };
                expect(missingMediaStore.value?.items).toHaveLength(2);
                expect(missingMediaStore.value?.items).toContainEqual(unrelatedRow);
                expect(missingMediaStore.value?.items).toContainEqual(
                    expect.objectContaining({ kind: 'loopStationSlot', slotId: 'missing-loop-slot' })
                );

                registerHandlerMap(getSessionLauncherHandlers());
                const stopTracking = initMissingMediaTracking();
                scope.onCancel(stopTracking);
                await executeAppAction({
                    type: 'editLoopStationSlot',
                    payload: {
                        kind: 'clear',
                        slotId: 'missing-loop-slot',
                        expectedBufferId: 'absent-committed-loop',
                    },
                });
                scope.throwIfAborted();
                expect(committedLoopStationStore.value?.slots.map((slot) => slot.id)).toEqual(['healthy-loop-slot']);
                expect(missingMediaStore.value?.items).toEqual([unrelatedRow]);
                stopTracking();

                const healthy = structuredClone(incoming);
                healthy.meta = {
                    ...healthy.meta,
                    name: 'Healthy Loop Station',
                    createdAt: CREATED_AT + 203,
                    updatedAt: CREATED_AT + 203,
                };
                healthy.loopStation = { slots: [incoming.loopStation.slots[1]!] };
                const healthyKey = project.getProjectSnapshotKey(healthy.meta.createdAt);
                indexedDb.seed('sourdaw-projects', 'projects', healthyKey, JSON.stringify(healthy));
                emitNotification.mockClear();
                await expect(project.loadRecentProject(healthyKey)).resolves.toBe('committed');
                scope.throwIfAborted();
                expect(projectStore.value?.name).toBe(healthy.meta.name);
                expect(loopStationStore.value?.slots).toMatchObject(healthy.loopStation.slots);
                expect(missingMediaStore.value?.items).toEqual([]);
                expect(emitNotification).not.toHaveBeenCalledWith(
                    'ui.notify',
                    expect.objectContaining({ level: 'warning' })
                );
            }),
        20_000
    );
});
