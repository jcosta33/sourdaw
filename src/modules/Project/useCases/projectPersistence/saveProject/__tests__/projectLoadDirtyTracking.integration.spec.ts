/**
 * A project the user just opened must not present itself as having unsaved
 * changes (audit M-011).
 *
 * The wiring under test is the real one: `initProjectDirtyTracking` is the
 * subscription the composition root installs, `replaceProjectData` is the path
 * every open/import takes, and both the project store and the track store are
 * the real singletons. Only the audio graph, CRDT durability and transport
 * edges are stubbed, because they reach IndexedDB and an AudioContext.
 * Five AudioEngine bindings are live: `getAudioContext`, `importCachedAudioBuffers`,
 * `prepareCachedAudioBuffersFromIdb`, and `resetAudioGraph` through hoisted spies,
 * plus `clearRuntimeCachedAudioBuffers` as an inline `vi.fn()`. The other listed
 * AudioEngine keys are unread graph-coverage stubs (`vi.fn()`).
 *
 * The defect is an ordering one: `replaceProjectData` hydrates the arrangement
 * and publishes `dirty: false` inside one `batchStoreUpdates`, but that helper
 * defers subscriber notification to the end of the batch — so the dirty
 * subscription runs *after* the clean metadata was already written, and the
 * user sees an unsaved-changes marker on a freshly opened project.
 */

import { change, init } from '@automerge/automerge';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const documentIdentity = vi.hoisted(() => ({ epoch: 0 }));

const {
    mockGetAudioContext,
    mockImportCachedAudioBuffers,
    mockPrepareCachedAudioBuffersFromIdb,
    mockResetAudioGraph,
    mockClearUndoHistory,
    mockCompactProject,
    mockProjectActionHistoryToStore,
    mockResetCrdtProject,
    mockFinalizeReset,
    mockStartCrdtAutoSave,
    mockUnloadLoadedExternalPlugins,
    mockEnsureTrackStrips,
    mockStopPlayback,
    mockNotifyUser,
    mockStopActiveAutoSave,
    mockSetAutoSaveHandle,
} = vi.hoisted(() => ({
    mockGetAudioContext: vi.fn(() => ({ sampleRate: 44_100 })),
    mockImportCachedAudioBuffers: vi.fn(() => Promise.resolve({ publish: vi.fn() })),
    mockPrepareCachedAudioBuffersFromIdb: vi.fn(() => Promise.resolve({ cancel: vi.fn(), publish: vi.fn() })),
    mockResetAudioGraph: vi.fn(),
    mockClearUndoHistory: vi.fn(),
    mockCompactProject: vi.fn(() => Promise.resolve()),
    mockProjectActionHistoryToStore: vi.fn(),
    mockResetCrdtProject: vi.fn((_name: string, onAuthorityReplaced?: () => void) => {
        documentIdentity.epoch += 1;
        onAuthorityReplaced?.();
        return Promise.resolve({ status: 'replaced', finalize: mockFinalizeReset });
    }),
    mockFinalizeReset: vi.fn(() => Promise.resolve('finalized')),
    mockStartCrdtAutoSave: vi.fn(() => () => {}),
    mockUnloadLoadedExternalPlugins: vi.fn(() => Promise.resolve()),
    mockEnsureTrackStrips: vi.fn(),
    mockStopPlayback: vi.fn(() => Promise.resolve()),
    mockNotifyUser: vi.fn(),
    mockStopActiveAutoSave: vi.fn(),
    mockSetAutoSaveHandle: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        readSoloWithheldPadIndexes: actual.readSoloWithheldPadIndexes,
        initializeRetiredCrumbsFromSnapshot: vi.fn(),
        engineParameterAdmissionRegistry: actual.engineParameterAdmissionRegistry,
        setTrackVcaMultiplier: vi.fn(),
        isNativeProgrammeOutputOwned: () => false,
        requestNativeLiveClipMove: vi.fn(),
        ensureAudioEngineInitialized: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
        captureLiveClapAuxReturnRemoval: vi.fn(() => null),
        clearParkedNativeClapAuxReturn: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
        resolveStoredControllerHosting: actual.resolveStoredControllerHosting,
        engineSampleRateOf: vi.fn((): number | null => null),
        acceptsSidechainInput: actual.acceptsSidechainInput,
        getSidechainTargetCapability: actual.getSidechainTargetCapability,
        findPadOutputHost: actual.findPadOutputHost,
        hasPadOutputHost: actual.hasPadOutputHost,
        hostsPadOutputs: actual.hostsPadOutputs,
        findMidiTransformDevice: actual.findMidiTransformDevice,
        isMidiTransformDevice: actual.isMidiTransformDevice,
        commitPitchEdit: vi.fn(),
        captureOfflineRenderSessionSource: vi.fn(() => {
            throw new Error('Unexpected selection render capture in this fixture');
        }),
        describeSubgraphPrintInput: vi.fn(),
        readLiveOfflineRenderProjectModels: vi.fn(),
        readLiveOfflineRenderSessionModels: vi.fn(),
        selectSubgraphPrintInput: vi.fn(),
        subgraphPrintInputsMatch: vi.fn(() => true),
        subscribeSubgraphPrintInputStores: vi.fn(() => () => undefined),
        isBuiltinSynthDevice: actual.isBuiltinSynthDevice,
        isBypassedNoteReceiver: actual.isBypassedNoteReceiver,
        isDrumDevice: actual.isDrumDevice,
        resolveDrumKitBy: actual.resolveDrumKitBy,
        resolveDrumKitOutputGain: actual.resolveDrumKitOutputGain,
        resolveDrumKitVoice: actual.resolveDrumKitVoice,
        resolveLiveNoteControls: actual.resolveLiveNoteControls,
        resolveNoteReceivingInstrument: actual.resolveNoteReceivingInstrument,
        openCachedAudioBufferHold: vi.fn(() => {
            throw new Error('Unexpected audio buffer residency hold in this fixture');
        }),
        captureOfflineRenderProjectSource: vi.fn(() => {
            throw new Error('Unexpected selection render capture in this fixture');
        }),
        captureOfflineRenderRuntimeInput: vi.fn(() => {
            throw new Error('Unexpected selection render capture in this fixture');
        }),
        builtinSynthVoice: { read: vi.fn() },
        rearmCommittedTrackInputMonitoring: vi.fn(async () => undefined),
        reconcileAutoInputMonitoring: vi.fn(),
        forgetProjectLatchedPedals: vi.fn(),
        stopTrackInputMonitoring: vi.fn(),

        startFaustNote: vi.fn(),
        takesCarriedNativeNotes: vi.fn(() => false),
        writeNativeBuiltinParameters: vi.fn(),
        mirrorDeviceChainDelta: vi.fn(() => Promise.resolve({ outcome: 'skipped', reason: 'no session' })),
        projectsToDifferentNativeBank: vi.fn(() => false),
        nativeLiveGraphSessionSplice: vi.fn(() => Promise.resolve({ outcome: 'skipped', reason: 'no session' })),
        discardDecodedAudioFile: vi.fn(),
        clearRuntimeCachedAudioBuffers: vi.fn(),
        getAudioContext: mockGetAudioContext,
        importCachedAudioBuffers: mockImportCachedAudioBuffers,
        prepareCachedAudioBuffersFromIdb: mockPrepareCachedAudioBuffersFromIdb,
        resetAudioGraph: mockResetAudioGraph,
        addMidiFxToStrip: vi.fn(),
        analyzePitchForClip: vi.fn(),
        applyNoteExpression: vi.fn(),
        applyRuntimeGraphDelta: vi.fn(),
        AudioEngineToken: {},
        readAudioEngine: vi.fn(),
        cacheAudioBuffer: vi.fn(),
        cancelPendingAudioBufferImport: vi.fn(),
        clearReportedLatency: vi.fn(),
        createRuntimeGraphTopologyFingerprint: vi.fn(),
        decodeAudioFile: vi.fn(),
        ensureBusStrip: vi.fn(),
        garbageCollectCachedAudioBuffersByAge: vi.fn(),
        garbageCollectCachedAudioBuffersBySize: vi.fn(),
        garbageCollectFreezeAudioBuffers: vi.fn(),
        getCachedAudioBuffer: vi.fn(),
        restoreUnpinnedAudioBuffersFromIdb: vi.fn(),
        holdAudioBufferForSession: vi.fn(),
        getCompensationDelay: vi.fn(),
        getMixLatencySeconds: vi.fn(),
        getDefaultBendRangeSemitones: vi.fn(),
        getDeviceChainTailSeconds: vi.fn(),
        getFrozenTrackPrintedLatency: vi.fn(() => 0),
        getEngineState: vi.fn(),
        getFactoryDrumKitByIndex: vi.fn(),
        getRuntimeGraphRevision: vi.fn(),
        getTrackStrip: vi.fn(),
        initializeTrackStripFromSnapshot: vi.fn(),
        matchesRuntimeDeviceChainTopology: vi.fn(),
        removeBusStrip: vi.fn(),
        removeMidiFxFromStrip: vi.fn(),
        removeSend: vi.fn(),
        removeTrackStrip: vi.fn(),
        deactivateTrackStrip: vi.fn(),
        renderTrackSubgraphOffline: vi.fn(),
        reportLatency: vi.fn(),
        resolveToasterPadBinding: vi.fn(),
        setBusGain: vi.fn(),
        setMasterGainValue: vi.fn(),
        setSend: vi.fn(),
        setTrackGain: vi.fn(),
        setTrackMute: vi.fn(),
        setTrackOutput: vi.fn(),
        setTrackPan: vi.fn(),
        setTrackSoloGate: vi.fn(),
        startInputMonitoring: vi.fn(),
        stopInputMonitoring: vi.fn(),
        unwireSidechainRoute: vi.fn(),
        updateDeviceBypass: vi.fn(),
        updateDeviceParam: vi.fn(),
        updateMidiFxBypass: vi.fn(),
        updateMidiFxParam: vi.fn(),
        wireSidechainRoute: vi.fn(),
        isDeviceCarriedByNativeSession: () => false,
        sendNativeLiveMidiChannel: () => Promise.resolve(true),
        releaseNativeLiveHolds: () => Promise.resolve(),
        discardNativeLiveHoldReleases: () => Promise.resolve(),
        sendNativeLiveMidiControl: () => Promise.resolve(true),
        sendNativeLiveMidiNote: () => Promise.resolve(true),
    };
});
vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    isAppActionConflictError: vi.fn(() => false),
    commitUndoEntry: vi.fn(),
    createUndoEntry: vi.fn(),
    commitRedoInverseCapture: vi.fn(),
    readUndoEntryForInverse: vi.fn<typeof import('#/modules/Command/useCases').readUndoEntryForInverse>(() => null),

    getExecutableAppActionEffect: vi.fn(() => null),
    describeAppActionRefusal: vi.fn(),
    isAppActionAdmissionRefusal: vi.fn(),
    executeUserAppAction: vi.fn(),
    clearUndoHistory: mockClearUndoHistory,
    reconcileSessionUndoForProject: vi.fn(),
    executeAppAction: vi.fn(),
    executeAppActionBatch: vi.fn(),
    REDO_NOT_APPLIED: Symbol('REDO_NOT_APPLIED'),
    UNDO_CONFLICT: Symbol('UNDO_CONFLICT'),
    isAppActionCommittedError: vi.fn(() => false),
    pushUndoEntry: vi.fn(),
    resetActionReplayAuthority: vi.fn(),
    syncActionReplayMetadata: vi.fn(),
}));
vi.mock('#/modules/CrdtDocument/useCases', () => ({
    getBranchesLostOnReplacement: () => ({ lost: [] }),
    projectRevisionMatchesLiveWithinProjection: vi.fn(() => {
        throw new Error('Unexpected selection render admission in this fixture');
    }),
    settlePendingProjectWritesAndCaptureRevision: vi.fn(() => {
        throw new Error('Unexpected selection render admission in this fixture');
    }),
    commandSourcePublicationMatches: vi.fn<
        typeof import('#/modules/CrdtDocument/useCases').commandSourcePublicationMatches
    >(() => false),
    stageCommandSourcePublication: vi.fn<
        typeof import('#/modules/CrdtDocument/useCases').stageCommandSourcePublication
    >(() => () => undefined),
    hasForeignPendingProjectWrites: vi.fn(() => false),
    captureDurableDocumentWitness: vi.fn(() => ''),
    durableDocumentMatchesLiveIgnoringSaveWrites: vi.fn(() => true),
    captureProjectMutationAuthorization: vi.fn(() => () => true),
    captureProjectRootIdentity: vi.fn<() => string>(() => 'root-identity'),
    captureProjectIdentity: vi.fn<() => string>(() => `document-identity-${documentIdentity.epoch}`),
    readOwnedProjectPublications: vi.fn(() => []),
    captureRootDocumentHeads: vi.fn(() => []),
    readRootListItemWritesSince: vi.fn(() => ({ status: 'absent' as const })),
    captureProjectRevision: vi.fn(),
    compactProject: mockCompactProject,
    createCrdtDoc: vi.fn(),
    DOC_BRANCHES: '__branches__',
    DOC_PREFIX_ROOT: 'root',
    getCrdtDoc: vi.fn(),
    getCrdtDocIds: vi.fn(),
    hasCrdtDoc: vi.fn(),
    mutateCrdtDoc: vi.fn(),
    persistCrdtProject: vi.fn(),
    beginBranchSession: vi.fn(),
    projectActionHistoryToStore: mockProjectActionHistoryToStore,
    projectRevisionMatchesLiveIgnoringCommandCheckpoint: vi.fn(() => true),
    projectRevisionMatchesLiveIgnoringSaveWrites: vi.fn(() => true),
    rootHeadsMatchLiveIgnoringSaveWrites: vi.fn(() => false),
    removeCrdtDoc: vi.fn(),
    projectBranchSession: vi.fn(),
    replaceCrdtDoc: vi.fn(),
    replaceCrdtDocInLineage: vi.fn(),
    resetCrdtProject: mockResetCrdtProject,
    endBranchSession: vi.fn(),
    runCrdtPersistenceBarrier: vi.fn(),
    sanitizeIncomingCrdtDocument: vi.fn(),
    readDocumentOrigins: vi.fn(() => []),
    setupProjectionBridge: vi.fn(),
    startCrdtAutoSave: mockStartCrdtAutoSave,
    subscribeToCrdtChanges: vi.fn(() => () => undefined),
    waitForCrdtDocumentTransition: vi.fn(),
}));
vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/PluginHost/useCases')>();
    return {
        captureExternalPluginAttachment: () => null,
        refreshExternalPluginTails: vi.fn(async () => {}),
        isFaustModule: actual.isFaustModule,
        findScannedPluginForDevice: actual.findScannedPluginForDevice,
        buildPortablePluginId: actual.buildPortablePluginId,
        isSupportedPluginFormat: actual.isSupportedPluginFormat,
        compileFaustDSP: actual.compileFaustDSP,
        createFaustNode: actual.createFaustNode,
        forgetRetiredPluginInstances: actual.forgetRetiredPluginInstances,
        getFaustModuleLatencyMs: actual.getFaustModuleLatencyMs,
        markExternalPluginEngineAttached: actual.markExternalPluginEngineAttached,
        registerBuiltinFaustDSP: actual.registerBuiltinFaustDSP,
        setPluginBypass: actual.setPluginBypass,
        setPluginParameter: actual.setPluginParameter,
        isFaustInstrumentModule: vi.fn(() => false),
        registerFaustDSP: vi.fn(),
        unloadPlugin: mockUnloadLoadedExternalPlugins,
        unloadPluginsBeforeProjectSwitch: mockUnloadLoadedExternalPlugins,
        settleProjectSwitchPluginTeardown: vi.fn(),
        unloadPluginCarryingLiveState: vi.fn(),
        readExternalPluginStatesBeforeEngineRetire: vi.fn(),
        activateExternalPlugin: vi.fn(),
        reconcileExternalPluginState: vi.fn(() => Promise.resolve('not-loaded' as const)),
        recordAcceptedExternalPluginState: vi.fn(),
        clearExternalPluginRestoreFailure: vi.fn(),
        findSupportedPlugin: vi.fn(),
        hasUnresolvedExternalPluginRestoreFailure: vi.fn(() => false),
        restorePluginState: vi.fn(),
    };
});
// The reset helper saves the outgoing project when a take closed into it.
vi.mock('../saveProject', () => ({ saveProject: vi.fn() }));
vi.mock('#/modules/Transport/useCases', () => ({
    preferencesSeededTransportState: vi.fn(),
    stopTrackInputMonitoring: vi.fn(),
    defaultTransportState: { masterGain: 75, isPlaying: false },
    ensureTrackStrips: mockEnsureTrackStrips,
    isTransportIdle: () => true,
    stopPlayback: mockStopPlayback,
    countSettledTakes: () => 0,
    restoreTimelineMapSnapshot: vi.fn(),
    restoreTransportSnapshot: vi.fn(),
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mockNotifyUser }));
vi.mock('../../helpers/autoSaveHandle', () => ({ setAutoSaveHandle: mockSetAutoSaveHandle }));
vi.mock('../../helpers/stopActiveAutoSave', () => ({ stopActiveAutoSave: mockStopActiveAutoSave }));
vi.mock('../../helpers/resetModuleStoresToDefault', async () => {
    const { defaultTrackState, trackStore } = await import('#/modules/Arrangement/stores');
    return {
        resetModuleStoresToDefault: () => trackStore.set(structuredClone(defaultTrackState)),
    };
});
vi.mock('../../helpers/runProjectLoadTransaction', async () => {
    const actual = await vi.importActual<typeof import('../../helpers/runProjectLoadTransaction')>(
        '../../helpers/runProjectLoadTransaction'
    );
    return {
        projectLoadEpoch: actual.projectLoadEpoch,
        runProjectLoadTransaction: (): ReturnType<typeof actual.runProjectLoadTransaction> => {
            const controller = new AbortController();
            let prepared = false;
            let activated = false;
            let abandoned = false;
            return {
                prepare: async () => {
                    if (abandoned) {
                        return false;
                    }
                    prepared = true;
                    return true;
                },
                activate: () => {
                    if (!prepared || abandoned) {
                        return false;
                    }
                    activated = true;
                    return true;
                },
                abandon: () => {
                    if (activated || abandoned) {
                        return;
                    }
                    abandoned = true;
                    controller.abort();
                },
                canActivate: () => !abandoned,
                isCurrent: () => activated,
                signal: controller.signal,
            };
        },
    };
});

import { fillCommittedLoopSlotsPort } from '#/app/__tests__/fillCommittedLoopSlotsPort';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { setArrangementEventBus } from '#/modules/Arrangement/useCases';

import { defaultProjectStoreState, projectStore } from '../../../../stores/projectStore';
import { replaceProjectData } from '../../helpers/replaceProjectData';
import { newProject } from '../../newProject';
import { projectLifecycleRegistry } from '../../projectLifecycleRegistry';
import { initProjectDirtyTracking } from '../initProjectDirtyTracking';

import type { TrackRemovedPayload, TrackSelectionChangedPayload } from '#/modules/Arrangement/events';
import type { HydratableProjectData } from '../../helpers/isHydratableProjectData';

fillCommittedLoopSlotsPort();

const LOADED_TRACK_ID = 'track-from-disk';
const LOADED_TRACK_NAME = 'Vocals (from disk)';

type ArrangementEvents = {
    'track.removed': TrackRemovedPayload;
    'track.selectionChanged': TrackSelectionChangedPayload;
};

function loadedProjectData(): HydratableProjectData {
    return {
        version: 1,
        meta: {
            name: 'Opened From Disk',
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_100_000,
            keyRoot: 5,
            scaleName: 'minor',
            tuning: { name: 'Equal Temperament', frequencies: [440] },
        },
        arrangement: {
            tracks: [
                {
                    id: LOADED_TRACK_ID,
                    name: LOADED_TRACK_NAME,
                    kind: 'audio',
                    clips: [],
                },
            ],
        },
    };
}

function alwaysCurrentTransaction() {
    return {
        prepare: () => Promise.resolve(true),
        activate: () => true,
        canActivate: () => true,
        isCurrent: () => true,
        complete: () => {},
        abandon: () => {},
    } as unknown as Parameters<typeof replaceProjectData>[0]['transaction'];
}

async function withRealAutomergeStoragePort<TResult>(
    operation: (readMutationCount: () => number) => Promise<TResult>
): Promise<TResult> {
    configureAutomergeStoragePort(null);
    flushAutomergeStorageWrites();
    let doc = init<Record<string, unknown>>();
    let mutations = 0;
    configureAutomergeStoragePort({
        getDoc: () => doc,
        hasDoc: () => true,
        getSemanticMessage: () => undefined,
        mutateDoc: ({ changeFn }) => {
            doc = change(doc, (draft) => changeFn(draft));
            mutations += 1;
        },
    });

    try {
        return await operation(() => mutations);
    } finally {
        configureAutomergeStoragePort(null);
        flushAutomergeStorageWrites();
    }
}

/**
 * The module hydrate a load runs writes neither store the dirty subscription
 * watches, and the production registration reaches every module this spec
 * replaces with a partial double, so one stand-in participant takes the place
 * of the modules it hydrates.
 */
const moduleHydrateParticipant = { module: 'ModuleHydrateStandIn', hydrateFromProjectData: vi.fn() };

describe('project load dirty tracking (audit M-011)', () => {
    let stopDirtyTracking: () => void = () => {};

    beforeEach(() => {
        vi.clearAllMocks();
        projectLifecycleRegistry.configure([moduleHydrateParticipant]);
        documentIdentity.epoch = 0;
        mockCompactProject.mockImplementation(async () => flushAutomergeStorageWrites());
        setArrangementEventBus(createEventBus<ArrangementEvents>());
        stopDirtyTracking();
        trackStore.set(structuredClone(defaultTrackState));
        projectStore.set({
            ...structuredClone(defaultProjectStoreState),
            name: 'Previous Project',
            createdAt: 1,
            updatedAt: 2,
            dirty: false,
            loading: false,
            keyRoot: 0,
            scaleName: 'chromatic',
            tuning: { name: 'Equal Temperament', frequencies: [440] },
            initialized: true,
        });
        stopDirtyTracking = initProjectDirtyTracking();
    });

    it('leaves a freshly opened project clean, with the opened arrangement in place', async () => {
        const result = await replaceProjectData({
            context: 'loadRecentProject',
            data: loadedProjectData(),
            transaction: alwaysCurrentTransaction(),
        });

        expect(result.status).toBe('committed');
        // The load really happened — otherwise "clean" would be vacuous.
        expect(trackStore.value?.tracks.map((track) => track.name)).toContain(LOADED_TRACK_NAME);
        expect(moduleHydrateParticipant.hydrateFromProjectData).toHaveBeenCalledOnce();
        expect(projectStore.value?.name).toBe('Opened From Disk');
        expect(projectStore.value?.dirty).toBe(false);
    });

    it('leaves an unedited named project clean after flushing deferred Automerge storage writes (#8460)', async () => {
        await withRealAutomergeStoragePort(async (readMutationCount) => {
            const result = await replaceProjectData({
                context: 'loadRecentProject',
                data: loadedProjectData(),
                transaction: alwaysCurrentTransaction(),
            });

            expect(result.status).toBe('committed');
            expect(readMutationCount()).toBeGreaterThan(0);
            expect(trackStore.value?.tracks.map((track) => track.name)).toContain(LOADED_TRACK_NAME);
            expect(projectStore.value?.name).toBe('Opened From Disk');
            expect(projectStore.value?.loading).toBe(false);
            expect(projectStore.value?.dirty).toBe(false);

            const current = trackStore.value ?? defaultTrackState;
            trackStore.set({
                ...current,
                tracks: current.tracks.map((track) =>
                    track.id === LOADED_TRACK_ID ? { ...track, name: 'Vocals (edited after load)' } : track
                ),
            });

            expect(projectStore.value?.dirty).toBe(true);
        });
    });

    it('still marks the project dirty when the user edits it after the load settles', async () => {
        await replaceProjectData({
            context: 'loadRecentProject',
            data: loadedProjectData(),
            transaction: alwaysCurrentTransaction(),
        });
        expect(projectStore.value?.dirty).toBe(false);

        const current = trackStore.value ?? defaultTrackState;
        trackStore.set({
            ...current,
            tracks: current.tracks.map((track) =>
                track.id === LOADED_TRACK_ID ? { ...track, name: 'Vocals (renamed by user)' } : track
            ),
        });

        expect(projectStore.value?.dirty).toBe(true);
    });

    it.each([
        { label: 'initial compaction persists', compactionRejects: false, identityPersistencePending: false },
        { label: 'initial compaction rejects', compactionRejects: true, identityPersistencePending: true },
    ])(
        'drains fresh-project track initialization before publishing clean metadata when $label',
        async ({ compactionRejects, identityPersistencePending }) => {
            mockCompactProject.mockImplementationOnce(async () => {
                flushAutomergeStorageWrites();
                if (compactionRejects) {
                    throw new Error('initial compaction failed');
                }
            });
            if (compactionRejects) {
                // Nothing of the fresh project reached storage, so its reset
                // cannot finalize and the minted identity stays non-durable.
                mockFinalizeReset.mockResolvedValueOnce('authority-mismatch');
            }

            await withRealAutomergeStoragePort(async (readMutationCount) => {
                await expect(newProject('Fresh Project')).resolves.toBe(true);

                expect(readMutationCount()).toBeGreaterThan(0);
                expect(trackStore.value?.tracks.some((track) => track.kind === 'master')).toBe(true);
                expect(projectStore.value).toMatchObject({
                    dirty: false,
                    identityPersistencePending,
                    loading: false,
                });

                const current = trackStore.value ?? defaultTrackState;
                trackStore.set({
                    ...current,
                    tracks: current.tracks.map((track) =>
                        track.kind === 'master' ? { ...track, name: 'Master (renamed by user)' } : track
                    ),
                });

                expect(projectStore.value?.dirty).toBe(true);
            });
        }
    );
});
