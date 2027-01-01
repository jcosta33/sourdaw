import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    holdNextNativePreparation,
    installNativePreparationWorker,
    settleNativePreparationWorkers,
} from '#/helpers/__tests__/nativePreparationWorker';
import { createControlledLockManager, type ControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { isRecord } from '#/utils/structuralEquality';

import { installMultiDatabaseIndexedDb, releaseHeldIndexedDbWrites } from './multiDatabaseIndexedDb';
import { awaitBeforeSettlement, createIsolatedCaseRunner, type CaseScope } from './saveIntegrationCaseScope';

const CREATED_AT = 1_700_000_000_000;
const CASE_TIMEOUT_MS = 30_000;
const MODULE_LOAD_TIMEOUT_MS = 180_000;
const STORAGE_LOCK_NAME = 'sourdaw:project-audio-storage';
/** The window the retired polling wait allowed (vi.waitFor's default timeout). */
const RETIRED_POLL_WINDOW_MS = 1_000;
const REFUSAL_PREFIX = '[saveProject] Project or audio changed during snapshot persistence';
const SAVE_FAILED_NOTICE = 'Save failed — your latest changes could not be persisted.';
const SUPERSEDED_DIAGNOSTIC =
    '[saveProject] Background snapshot was superseded by newer edits; the project stays dirty for the next save.';

type IndexedDbFixture = ReturnType<typeof installMultiDatabaseIndexedDb>;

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

function stereoBuffer(left: readonly number[], right: readonly number[]): AudioBuffer {
    const buffer = createAudioBuffer(2, left.length, 48_000);
    buffer.copyToChannel(new Float32Array(left), 0);
    buffer.copyToChannel(new Float32Array(right), 1);
    return buffer;
}

let lockManager: ControlledLockManager;

function loadProjectModules() {
    return Promise.all([
        import('#/modules/AudioEngine/useCases'),
        import('#/modules/AudioEngine/stores'),
        import('#/modules/Arrangement/useCases'),
        Promise.all([
            import('../../durableOwnership/collectDurableOwnedAudioBufferIds'),
            import('../../../getDurableProjectOwnerId'),
            import('../../getProjectSnapshotKey'),
            import('../markDirty'),
            import('../renameProject'),
            import('../saveProject'),
            import('../../projectIdentityTransitionDependencies'),
        ]).then(
            ([
                { collectDurableOwnedAudioBufferIds },
                { getDurableProjectOwnerId },
                { getProjectSnapshotKey },
                { markDirty },
                { renameProject },
                { saveProject },
                { setProjectIdentityTransitionDependencies },
            ]) => ({
                collectDurableOwnedAudioBufferIds,
                getDurableProjectOwnerId,
                getProjectSnapshotKey,
                markDirty,
                renameProject,
                saveProject,
                setProjectIdentityTransitionDependencies,
            })
        ),
        import('../../../../stores/projectStore'),
        import('#/modules/CrdtDocument/useCases'),
        import('../../helpers/resetModuleStoresToDefault'),
        import('../../../createFreshProjectMetadata'),
        import('#/modules/Collaboration/ports'),
        import('#/infra/storage/withProjectAudioStorageLock'),
        import('#/modules/Command/stores'),
        import('#/modules/WorkspaceShell/useCases'),
        import('#/infra/logger/appLogger'),
        import('#/infra/di/testing/injectDependencies'),
        import('#/utils/Notification/notifyUser'),
        import('#/app/registerProjectLifecycle'),
        import('#/app/registerSupportingServicePorts'),
        import('#/app/configureProjectOriginalMediaPort'),
        import('#/app/__tests__/fillCommandRegisteredPorts'),
        import('#/app/__tests__/fillCrdtDocumentRegisteredPorts'),
        import('#/app/__tests__/fillTransportRegisteredPorts'),
    ]);
}

/** A fresh module graph per case: the save queue and every store are module state. */
async function openProjectWithCachedStereoClip(scope: CaseScope) {
    const [
        {
            cacheAudioBuffer,
            configureDurableAudioBufferOwnership,
            createAudioEngine,
            registerAudioEngine,
            restoreCachedAudioBuffersFromIdb,
        },
        { audioBufferCache },
        { addClip, addTrack, getArrangementHandlers, renameTrack, setArrangementEventBus },
        project,
        { projectStore },
        { registerCrdtStorageRuntime, resetCrdtProjectAuthority },
        { resetModuleStoresToDefault },
        { createFreshProjectMetadata },
        { configureCollaborationAssetOwner },
        { withProjectAudioStorageLock },
        { registerHandlerMap },
        { getWorkspaceHandlers },
        { logger },
        { injectDependencies },
        { notifyUser },
        { registerProjectLifecycle },
        { registerSupportingServicePorts },
        { configureProjectOriginalMediaPort },
        { fillCommandRegisteredPorts },
        { fillCrdtDocumentRegisteredPorts },
        { fillTransportRegisteredPorts },
    ] = await loadProjectModules();
    scope.throwIfAborted();
    const notifications: { message: string; level: string }[] = [];
    injectDependencies(notifyUser, {
        eventBus: {
            emit: vi.fn((event: string, payload: { message: string; level: string }) => {
                if (event === 'ui.notify') {
                    notifications.push({ message: payload.message, level: payload.level });
                }
                return Promise.resolve();
            }),
        },
    });
    const audioEngine = createAudioEngine();
    registerAudioEngine(audioEngine);
    const context = audioEngine.context as AudioContext & { createBuffer: typeof createAudioBuffer };
    context.createBuffer = createAudioBuffer;
    await restoreCachedAudioBuffersFromIdb({ audioContext: context });
    scope.throwIfAborted();
    setArrangementEventBus({ emit: vi.fn(() => Promise.resolve()) });
    registerHandlerMap(getArrangementHandlers());
    registerHandlerMap({ saveProject: getWorkspaceHandlers().saveProject });
    registerCrdtStorageRuntime();
    configureCollaborationAssetOwner({ captureOwnerId: project.getDurableProjectOwnerId });
    configureDurableAudioBufferOwnership(project.collectDurableOwnedAudioBufferIds);
    project.setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
    resetCrdtProjectAuthority('Continuation');
    registerProjectLifecycle();
    registerSupportingServicePorts();
    configureProjectOriginalMediaPort();
    fillCommandRegisteredPorts();
    fillCrdtDocumentRegisteredPorts();
    fillTransportRegisteredPorts();
    resetModuleStoresToDefault();
    projectStore.set({
        ...createFreshProjectMetadata({ name: 'Continuation', loading: false, initialized: true }),
        createdAt: CREATED_AT,
        updatedAt: CREATED_AT,
        dirty: true,
    });

    const track = addTrack({ name: 'Close Drums', kind: 'audio' });
    if (!track) {
        throw new Error('expected an audio track');
    }
    const bufferId = cacheAudioBuffer({ buffer: stereoBuffer([0.25, -0.25, 0.1], [0.12, -0.12, 0.05]) });
    const clip = addClip({
        trackId: track.id,
        name: 'Deterministic close drums',
        startBeat: 0,
        endBeat: 2,
        type: 'audio',
        audioBufferId: bufferId,
    });
    if (!clip) {
        throw new Error('expected an audio clip');
    }
    const warn = vi.spyOn(logger, 'warn');
    const error = vi.spyOn(logger, 'error');
    const persistenceFailures = (): string[] =>
        warn.mock.calls
            .filter(([message]) => message === '[saveProject] Project persistence failed:')
            .map(([, error]) => (error instanceof Error ? error.message : String(error)));
    const saveProjectActionErrors = (): string[] =>
        error.mock.calls
            .map(([logged]) => (logged instanceof Error ? logged.message : String(logged)))
            .filter(
                (message) =>
                    message.includes('Action handler rejected for action: saveProject') ||
                    message.includes('Action storage commit failed for action: saveProject')
            );
    const supersededWarnings = (): number =>
        warn.mock.calls.filter(([message]) => message === SUPERSEDED_DIAGNOSTIC).length;
    return {
        audioBufferCache,
        bufferId,
        clip,
        cacheAudioBuffer,
        notifications,
        persistenceFailures,
        project,
        projectStore,
        renameTrack,
        saveProjectActionErrors,
        supersededWarnings,
        track,
        withProjectAudioStorageLock,
    };
}

type OpenedProject = Awaited<ReturnType<typeof openProjectWithCachedStereoClip>>;

/** Resolves on `event`; fails by name when the save ends without reaching it. */
async function awaitBeforeSaveSettles(
    event: Promise<void>,
    saving: Promise<boolean>,
    missed: string,
    signal?: AbortSignal
): Promise<void> {
    await awaitBeforeSettlement(event, saving, `the save settled without ${missed}`, signal);
}

async function awaitStorageLockRequest(
    lockRequested: Promise<void>,
    saving: Promise<boolean>,
    signal?: AbortSignal
): Promise<void> {
    await awaitBeforeSaveSettles(lockRequested, saving, `requesting the ${STORAGE_LOCK_NAME} lock`, signal);
}

/** Holds the project audio storage lock, then starts a save that has not yet reached its own lock request. */
function startSaveBeforeItsLockRequest(
    opened: OpenedProject,
    scope: CaseScope
): {
    release: () => void;
    saving: Promise<boolean>;
    lockRequested: Promise<void>;
} {
    const gate = Promise.withResolvers<void>();
    scope.onCancel(() => gate.resolve());
    void scope.track(opened.withProjectAudioStorageLock(() => gate.promise));
    const lockRequested = lockManager.nextRequest(STORAGE_LOCK_NAME);
    return { release: gate.resolve, saving: scope.track(opened.project.saveProject()), lockRequested };
}

/** Holds the project audio storage lock, so a save that starts now stops inside its preflight. */
async function startSaveHeldInPreflight(
    opened: OpenedProject,
    scope: CaseScope
): Promise<{ release: () => void; saving: Promise<boolean> }> {
    const { release, saving, lockRequested } = startSaveBeforeItsLockRequest(opened, scope);
    await awaitStorageLockRequest(lockRequested, saving, scope.signal);
    return { release, saving };
}

type ArrangementStore = typeof import('../../../../stores/arrangementStore').arrangementStore;

type SlowWorkerRequest = {
    signal: AbortSignal;
    /** Runs the callback in a later task, so a write is not part of the save's own action. */
    afterTask: (callback: () => void) => void;
};

function rejectWhenAborted(signal: AbortSignal): Promise<never> {
    if (signal.aborted) {
        return Promise.reject(new Error('Worker request abandoned'));
    }
    return new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('Worker request abandoned')), { once: true });
    });
}

async function awaitWorkerAbortAfterEdit(
    requestAborted: Promise<void>,
    saving: Promise<boolean>,
    editChecked: Promise<void>,
    releaseWorker: () => void,
    caseSignal: AbortSignal
): Promise<void> {
    let rejectCaseAbort: ((error: Error) => void) | undefined;
    const caseAborted = new Promise<'aborted'>((_resolve, reject) => {
        rejectCaseAbort = reject;
    });
    const handleCaseAbort = (): void => {
        releaseWorker();
        const reason: unknown = caseSignal.reason;
        rejectCaseAbort?.(reason instanceof Error ? reason : new Error('Test case cancelled during teardown'));
    };
    if (caseSignal.aborted) {
        handleCaseAbort();
    } else {
        caseSignal.addEventListener('abort', handleCaseAbort, { once: true });
    }
    try {
        const outcome = await Promise.race([
            requestAborted.then(() => 'request-aborted' as const),
            saving.then(
                () => 'save-settled' as const,
                () => 'save-settled' as const
            ),
            editChecked.then(() => 'edit-checked' as const),
            caseAborted,
        ]);
        if (outcome === 'request-aborted') {
            return;
        }
        releaseWorker();
        if (outcome === 'save-settled') {
            throw new Error('the save settled without abandoning its Worker request');
        }
        throw new Error('the save did not abandon its Worker request after the edit');
    } finally {
        caseSignal.removeEventListener('abort', handleCaseAbort);
    }
}

function afterEditFrame(callback: () => void, caseSignal: AbortSignal): void {
    if (caseSignal.aborted) {
        return;
    }
    const onAbort = (): void => {
        cancelAnimationFrame(frameId);
    };
    const frameId = requestAnimationFrame(() => {
        caseSignal.removeEventListener('abort', onAbort);
        if (!caseSignal.aborted) {
            callback();
        }
    });
    caseSignal.addEventListener('abort', onAbort, { once: true });
}

async function awaitAbortAfterEdit(
    signal: AbortSignal,
    afterTask: (callback: () => void) => void,
    applyEdit: () => void | Promise<void>,
    caseSignal: AbortSignal
): Promise<void> {
    if (caseSignal.aborted) {
        throw new Error('Test case cancelled during teardown');
    }
    const missed = Promise.withResolvers<never>();
    const onCaseAbort = (): void => {
        missed.reject(new Error('Test case cancelled during teardown'));
    };
    caseSignal.addEventListener('abort', onCaseAbort, { once: true });
    const aborted = rejectWhenAborted(signal);
    const checkAfterEdit = async (): Promise<void> => {
        await applyEdit();
        afterEditFrame(
            () =>
                afterTask(() => {
                    if (!signal.aborted) {
                        missed.reject(new Error('the save did not abandon its Worker request after the edit'));
                    }
                }),
            caseSignal
        );
    };
    afterTask(() => {
        void checkAfterEdit().catch(missed.reject);
    });
    try {
        await Promise.race([aborted, missed.promise]);
    } finally {
        caseSignal.removeEventListener('abort', onCaseAbort);
    }
}

/**
 * Scripts the Worker round trip of the first `scriptedAttempts` save preparations and records every attempt: how many
 * preparations were planned, which Worker requests were made, and which attempts materialized.
 * Later attempts keep the fixture's own local materialization, so a retry can complete.
 */
async function stubSlowMaterializationWorker(
    behaviour: (request: SlowWorkerRequest & { attempt: number }) => Promise<void>,
    scriptedAttempts = 1,
    caseSignal?: AbortSignal
) {
    const arrangementStoreModule = await import('../../../../stores/arrangementStore');
    const prepare = arrangementStoreModule.prepareArrangementStoreState;
    const signals: AbortSignal[] = [];
    const materializedAttempts: number[] = [];
    let attempts = 0;
    const requestAborted = Promise.withResolvers<void>();
    vi.spyOn(arrangementStoreModule, 'prepareArrangementStoreState').mockImplementation((...args) => {
        const plan = prepare(...args);
        if (!plan) {
            return plan;
        }
        attempts += 1;
        const attempt = attempts;
        const materialize = (): void => {
            materializedAttempts.push(attempt);
            plan.materialize();
        };
        if (attempt > scriptedAttempts) {
            // Observe the retry without copying the plan, which would evaluate its Worker request.
            const materializeRetry = plan.materialize.bind(plan);
            vi.spyOn(plan, 'materialize').mockImplementation(() => {
                materializedAttempts.push(attempt);
                materializeRetry();
            });
            return plan;
        }
        return {
            ...plan,
            requestMaterialization: (signal: AbortSignal) => {
                signals.push(signal);
                if (signal.aborted) {
                    requestAborted.resolve();
                } else {
                    signal.addEventListener('abort', () => requestAborted.resolve(), { once: true });
                }
                return behaviour({
                    attempt,
                    signal,
                    afterTask: (callback) => {
                        if (caseSignal?.aborted) {
                            return;
                        }
                        const onAbort = (): void => {
                            clearTimeout(timer);
                        };
                        const timer = setTimeout(() => {
                            caseSignal?.removeEventListener('abort', onAbort);
                            if (!caseSignal?.aborted) {
                                callback();
                            }
                        }, 0);
                        caseSignal?.addEventListener('abort', onAbort, { once: true });
                    },
                });
            },
            materialize,
        };
    });
    return {
        signals,
        requestAborted: requestAborted.promise,
        attempts: () => attempts,
        materializedAttempts: () => materializedAttempts,
    };
}

/** Counts the live subscriptions a save's preparation holds to watch for edits: CRDT changes and the project store. */
async function countCrdtChangeSubscriptions() {
    const [crdtModule, { projectStore }] = await Promise.all([
        import('#/modules/CrdtDocument/useCases'),
        import('../../../../stores/projectStore'),
    ]);
    let live = 0;
    function counted<Listener>(subscribe: (listener: Listener) => () => void): (listener: Listener) => () => void {
        return (listener) => {
            live += 1;
            const unsubscribe = subscribe(listener);
            let released = false;
            return () => {
                if (!released) {
                    released = true;
                    live -= 1;
                }
                unsubscribe();
            };
        };
    }
    const subscribeToCrdtChanges = counted(crdtModule.subscribeToCrdtChanges);
    const subscribeToProject = counted(projectStore.subscribe.bind(projectStore));
    vi.spyOn(crdtModule, 'subscribeToCrdtChanges').mockImplementation(subscribeToCrdtChanges);
    vi.spyOn(projectStore, 'subscribe').mockImplementation(subscribeToProject);
    return { active: (): number => live };
}

const SERIAL_SNAPSHOT_WORK = ['capture', 'build', 'first save settled', 'capture', 'build'];

/** Records each save's plugin capture and snapshot build, in order, through the real implementations. */
async function traceSnapshotWork(): Promise<{ events: string[]; markSettled: (save: Promise<boolean>) => void }> {
    const [buildModule, captureModule] = await Promise.all([
        import('../../fileIO/buildProjectData'),
        import('../captureExternalPluginStates'),
    ]);
    const events: string[] = [];
    const buildProjectData = buildModule.buildProjectData;
    vi.spyOn(buildModule, 'buildProjectData').mockImplementation((...args) => {
        events.push('build');
        return buildProjectData(...args);
    });
    const captureExternalPluginStates = captureModule.captureExternalPluginStates;
    vi.spyOn(captureModule, 'captureExternalPluginStates').mockImplementation((...args) => {
        events.push('capture');
        return captureExternalPluginStates(...args);
    });
    return {
        events,
        markSettled: (save) => {
            void save.then(
                () => events.push('first save settled'),
                () => events.push('first save settled')
            );
        },
    };
}

/** Holds the named-project snapshot write, the last durable step after both durability receipts. */
async function startSaveHeldAtSnapshotWrite(
    opened: OpenedProject,
    indexedDb: IndexedDbFixture,
    scope: CaseScope,
    options?: Parameters<OpenedProject['project']['saveProject']>[0]
): Promise<{ release: () => void; saving: Promise<boolean> }> {
    scope.throwIfAborted();
    const release = (): void => {
        indexedDb.resumeNamedProjectWriteSettlements();
        indexedDb.releaseNextNamedProjectWriteSettlement();
    };
    scope.onCancel(release);
    indexedDb.pauseNamedProjectWriteSettlements();
    const writePending = indexedDb.namedProjectWriteSettlementPending();
    const saving = scope.track(opened.project.saveProject(options));
    await awaitBeforeSaveSettles(writePending, saving, 'leaving a named-project write pending', scope.signal);
    expect(indexedDb.pendingNamedProjectWriteSettlements()).toBe(1);
    return {
        release,
        saving,
    };
}

/**
 * Starts a save whose Worker preparation answers only after the retired polling window, and resolves once its
 * named-project write is pending. The window is real time, because that poll's limit was.
 */
async function startSaveSlowerThanRetiredPoll(
    opened: OpenedProject,
    indexedDb: IndexedDbFixture,
    scope: CaseScope,
    options?: Parameters<OpenedProject['project']['saveProject']>[0]
) {
    const preparation = holdNextNativePreparation();
    scope.onCancel(() => preparation.release());
    const held = startSaveHeldAtSnapshotWrite(opened, indexedDb, scope, options);
    void held.catch(() => undefined);
    const first = await scope.wait(
        Promise.race([
            preparation.requested.then(() => 'preparation requested' as const),
            held.then(() => 'write pending' as const),
        ])
    );
    expect(first).toBe('preparation requested');
    let windowTimer: ReturnType<typeof setTimeout> | undefined;
    const windowElapsed = new Promise<'window elapsed'>((resolve) => {
        windowTimer = setTimeout(() => resolve('window elapsed'), RETIRED_POLL_WINDOW_MS * 1.5);
    });
    scope.onCancel(() => {
        if (windowTimer !== undefined) {
            clearTimeout(windowTimer);
        }
    });
    try {
        expect(await scope.wait(Promise.race([held.then(() => 'write pending' as const), windowElapsed]))).toBe(
            'window elapsed'
        );
    } finally {
        if (windowTimer !== undefined) {
            clearTimeout(windowTimer);
        }
    }
    preparation.release();
    return held;
}

function trackNames(json: unknown): string[] {
    if (typeof json !== 'string') {
        throw new TypeError('expected a saved project snapshot');
    }
    const snapshot: unknown = JSON.parse(json);
    if (!isRecord(snapshot) || !isRecord(snapshot.arrangement) || !Array.isArray(snapshot.arrangement.tracks)) {
        throw new TypeError('expected saved arrangement tracks');
    }
    return snapshot.arrangement.tracks.map((track: unknown) => {
        if (!isRecord(track) || typeof track.name !== 'string') {
            throw new TypeError('expected a saved track name');
        }
        return track.name;
    });
}

/** The track names of each named-project snapshot written, oldest first. */
function writtenTrackNames(indexedDb: IndexedDbFixture, opened: OpenedProject): string[][] {
    const key = opened.project.getProjectSnapshotKey(CREATED_AT);
    return indexedDb.committedWrites('sourdaw-projects', 'projects', key).map(trackNames);
}

function savedTrackNames(indexedDb: IndexedDbFixture, opened: OpenedProject): string[] {
    return trackNames(indexedDb.get('sourdaw-projects', 'projects', opened.project.getProjectSnapshotKey(CREATED_AT)));
}

function savedWarpEnabled(indexedDb: IndexedDbFixture, opened: OpenedProject): boolean | undefined {
    const json = indexedDb.get('sourdaw-projects', 'projects', opened.project.getProjectSnapshotKey(CREATED_AT));
    if (typeof json !== 'string') {
        throw new TypeError('expected a saved project snapshot');
    }
    const snapshot: unknown = JSON.parse(json);
    if (!isRecord(snapshot) || !Array.isArray(snapshot.warpStates)) {
        throw new TypeError('expected warp states in the saved project snapshot');
    }
    const states: unknown[] = snapshot.warpStates;
    const state = states.find((value) => isRecord(value) && value.clipId === opened.clip.id);
    return isRecord(state) && typeof state.enabled === 'boolean' ? state.enabled : undefined;
}

describe('saveProject snapshot continuation', () => {
    const { runIsolatedCase, settleActiveCase } = createIsolatedCaseRunner();

    // The cold load took 34 s, and over 60 s on a busier run: longer than one case may (#9045).
    beforeAll(async () => {
        await loadProjectModules();
    }, MODULE_LOAD_TIMEOUT_MS);

    beforeEach(() => {
        installNativePreparationWorker();
        vi.resetModules();
        localStorage.clear();
        lockManager = createControlledLockManager();
        vi.stubGlobal('navigator', { ...navigator, locks: lockManager.locks });
    });

    afterEach(async () => {
        try {
            await settleActiveCase(async () => {
                releaseHeldIndexedDbWrites();
                await settleNativePreparationWorkers();
            });
        } finally {
            const [{ stopActiveAutoSave }, { clearHandlerRegistry }, { Container }] = await Promise.all([
                import('../../helpers/stopActiveAutoSave'),
                import('#/modules/Command/stores'),
                import('#/infra/di/Container'),
            ]);
            stopActiveAutoSave();
            clearHandlerRegistry();
            Container.clear();
            vi.restoreAllMocks();
            vi.unstubAllGlobals();
        }
    }, CASE_TIMEOUT_MS);

    it(
        'keeps the saved revision when the clean flag is published',
        () =>
            runIsolatedCase(async (scope) => {
                const indexedDb = installMultiDatabaseIndexedDb();
                const opened = await openProjectWithCachedStereoClip(scope);
                const { captureProjectRevision, getCrdtDoc } = await import('#/modules/CrdtDocument/useCases');
                const { flushAutomergeStorageWrites } = await import('#/infra/store/storage/createAutomergeStorage');

                expect(await opened.project.saveProject()).toBe(true);
                expect(opened.projectStore.value?.dirty).toBe(false);
                const saved = indexedDb.get(
                    'sourdaw-projects',
                    'projects',
                    opened.project.getProjectSnapshotKey(CREATED_AT)
                );
                expect(typeof saved).toBe('string');
                if (typeof saved !== 'string') {
                    throw new TypeError('expected a saved project snapshot');
                }
                const snapshot: unknown = JSON.parse(saved);
                if (!isRecord(snapshot) || !isRecord(snapshot.meta) || typeof snapshot.meta.name !== 'string') {
                    throw new TypeError('expected saved project metadata');
                }
                expect(snapshot.meta.name).toBe('Continuation');
                const revision = captureProjectRevision();
                const meta = structuredClone(getCrdtDoc('root')?.projectMeta);
                flushAutomergeStorageWrites();
                expect(getCrdtDoc('root')?.projectMeta).toEqual(meta);
                expect(captureProjectRevision()).toBe(revision);
                opened.project.renameProject('Later edit');
                flushAutomergeStorageWrites();
                expect(opened.projectStore.value?.dirty).toBe(true);
                expect(captureProjectRevision()).not.toBe(revision);
            }),
        CASE_TIMEOUT_MS
    );

    it(
        'saves when an autosave starts while the requested save waits in its preflight (#5984)',
        () =>
            runIsolatedCase(async (scope) => {
                installMultiDatabaseIndexedDb();
                const opened = await openProjectWithCachedStereoClip(scope);
                const trace = await traceSnapshotWork();

                const requested = await startSaveHeldInPreflight(opened, scope);
                trace.markSettled(requested.saving);
                const autosave = scope.track(opened.project.saveProject());
                requested.release();

                expect({ requested: await requested.saving, autosave: await autosave }).toEqual({
                    requested: true,
                    autosave: true,
                });
                expect(opened.persistenceFailures()).toEqual([]);
                expect(opened.projectStore.value?.dirty).toBe(false);
                expect(trace.events).toEqual(SERIAL_SNAPSHOT_WORK);
            }),
        CASE_TIMEOUT_MS
    );

    it(
        'saves when the user saves while an autosave waits in its preflight',
        () =>
            runIsolatedCase(async (scope) => {
                installMultiDatabaseIndexedDb();
                const opened = await openProjectWithCachedStereoClip(scope);
                const trace = await traceSnapshotWork();

                const autosave = await startSaveHeldInPreflight(opened, scope);
                trace.markSettled(autosave.saving);
                const requested = scope.track(opened.project.saveProject());
                autosave.release();

                expect({ autosave: await autosave.saving, requested: await requested }).toEqual({
                    autosave: true,
                    requested: true,
                });
                expect(opened.persistenceFailures()).toEqual([]);
                expect(trace.events).toEqual(SERIAL_SNAPSHOT_WORK);
            }),
        CASE_TIMEOUT_MS
    );

    it(
        'captures plugin state again for a save queued after a dirty mark during the earlier save',
        () =>
            runIsolatedCase(async (scope) => {
                installMultiDatabaseIndexedDb();
                const opened = await openProjectWithCachedStereoClip(scope);
                const trace = await traceSnapshotWork();

                const first = await startSaveHeldInPreflight(opened, scope);
                trace.markSettled(first.saving);
                opened.project.markDirty();
                const queued = scope.track(opened.project.saveProject());
                first.release();

                expect({ first: await first.saving, queued: await queued }).toEqual({ first: true, queued: true });
                expect(opened.persistenceFailures()).toEqual([]);
                expect(trace.events).toEqual(SERIAL_SNAPSHOT_WORK);
            }),
        CASE_TIMEOUT_MS
    );

    it(
        'persists an edit that refused the earlier save through the save queued behind it',
        () =>
            runIsolatedCase(async (scope) => {
                const indexedDb = installMultiDatabaseIndexedDb();
                const opened = await openProjectWithCachedStereoClip(scope);

                const first = await startSaveHeldInPreflight(opened, scope);
                opened.renameTrack(opened.track.id, 'Edited during the first save');
                const queued = scope.track(opened.project.saveProject());
                first.release();

                expect({ first: await first.saving, queued: await queued }).toEqual({ first: false, queued: true });
                expect(opened.persistenceFailures()).toEqual([]);
                expect(opened.notifications.filter(({ message }) => message === SAVE_FAILED_NOTICE)).toEqual([]);
                expect(opened.supersededWarnings()).toBe(1);
                expect(savedTrackNames(indexedDb, opened)).toEqual(['Edited during the first save']);
            }),
        CASE_TIMEOUT_MS
    );

    it(
        'keeps saving after a save rejects outside its failure handling',
        () =>
            runIsolatedCase(async (scope) => {
                const indexedDb = installMultiDatabaseIndexedDb();
                const opened = await openProjectWithCachedStereoClip(scope);
                const snapshotKeyModule = await import('../../getProjectSnapshotKey');
                const failure = new Error('snapshot key unavailable');
                vi.spyOn(snapshotKeyModule, 'getProjectSnapshotKey').mockImplementationOnce(() => {
                    throw failure;
                });
                const unhandled: unknown[] = [];
                const recordUnhandled = (reason: unknown): void => {
                    unhandled.push(reason);
                };
                process.on('unhandledRejection', recordUnhandled);
                try {
                    const first = scope.track(opened.project.saveProject());
                    const second = scope.track(opened.project.saveProject());
                    const settled = await Promise.allSettled([first, second]);
                    await new Promise((resolve) => setTimeout(resolve, 0));
                    const third = await scope.track(opened.project.saveProject());
                    await new Promise((resolve) => setTimeout(resolve, 0));

                    expect(settled).toEqual([
                        { status: 'rejected', reason: failure },
                        { status: 'fulfilled', value: true },
                    ]);
                    expect(third).toBe(true);
                    expect(unhandled).toEqual([]);
                } finally {
                    process.off('unhandledRejection', recordUnhandled);
                }
                expect(opened.projectStore.value?.dirty).toBe(false);
                expect(savedTrackNames(indexedDb, opened)).toEqual(['Close Drums']);
            }),
        CASE_TIMEOUT_MS
    );

    it(
        'saves when the cached clip PCM becomes durable while the preflight waits for it',
        () =>
            runIsolatedCase(async (scope) => {
                const indexedDb = installMultiDatabaseIndexedDb();
                indexedDb.pauseAudioWriteSettlements();
                const opened = await openProjectWithCachedStereoClip(scope);
                await awaitBeforeSettlement(
                    indexedDb.audioWriteSettlementPending(),
                    scope.track(opened.withProjectAudioStorageLock(() => Promise.resolve())),
                    'audio storage settled without leaving an audio write pending',
                    scope.signal
                );
                expect(indexedDb.pendingAudioWriteSettlements()).toBe(1);

                const lockRequested = lockManager.nextRequest(STORAGE_LOCK_NAME);
                const saving = scope.track(opened.project.saveProject());
                await awaitStorageLockRequest(lockRequested, saving, scope.signal);
                expect(indexedDb.pendingAudioWriteSettlements()).toBe(1);
                indexedDb.resumeAudioWriteSettlements();
                while (indexedDb.pendingAudioWriteSettlements() > 0) {
                    indexedDb.releaseNextAudioWriteSettlement();
                }

                expect(await saving).toBe(true);
                expect(opened.persistenceFailures()).toEqual([]);
                expect(indexedDb.get('sourdaw-audio', 'buffers', opened.bufferId)).toBeDefined();
            }),
        CASE_TIMEOUT_MS
    );

    it(
        'requests the project audio storage lock only after its Worker preparation settles, however long that takes',
        () =>
            runIsolatedCase(async (scope) => {
                installMultiDatabaseIndexedDb();
                const opened = await openProjectWithCachedStereoClip(scope);
                const preparation = holdNextNativePreparation();
                scope.onCancel(() => {
                    preparation.release();
                    vi.useRealTimers();
                });
                let preparationReached = false;
                void preparation.requested.then(() => {
                    preparationReached = true;
                    return preparationReached;
                });
                // Save's IndexedDB preflight runs on timers; automatic advance lets it settle while
                // explicit fake time still models the held Worker window.
                vi.useFakeTimers({
                    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
                    shouldAdvanceTime: true,
                });
                const save = startSaveBeforeItsLockRequest(opened, scope);
                try {
                    const firstToHappen = await scope.wait(
                        Promise.race([
                            preparation.requested.then(() => 'preparation reached' as const),
                            save.saving.then(
                                () => 'save settled' as const,
                                () => 'save settled' as const
                            ),
                        ])
                    );
                    expect(firstToHappen).toBe('preparation reached');
                    expect(preparationReached).toBe(true);
                    const requestsWhileHeld = lockManager.requestedNames.length;
                    const retiredWindowElapsed = vi.fn();
                    setTimeout(retiredWindowElapsed, RETIRED_POLL_WINDOW_MS + 1);
                    await vi.advanceTimersByTimeAsync(RETIRED_POLL_WINDOW_MS * 2);
                    expect(retiredWindowElapsed).toHaveBeenCalledOnce();
                    expect(lockManager.requestedNames).toHaveLength(requestsWhileHeld);
                    // The save's later work waits on real timers; only the held window is faked.
                    vi.useRealTimers();

                    preparation.release();
                    await awaitStorageLockRequest(save.lockRequested, save.saving, scope.signal);
                    expect(lockManager.requestedNames.slice(requestsWhileHeld)).toContain(STORAGE_LOCK_NAME);
                    save.release();

                    expect(await save.saving).toBe(true);
                } finally {
                    save.release();
                    preparation.release();
                    vi.useRealTimers();
                }
                expect(opened.persistenceFailures()).toEqual([]);
            }),
        CASE_TIMEOUT_MS
    );

    it(
        'refuses a project edit that lands while the preflight waits',
        () =>
            runIsolatedCase(async (scope) => {
                installMultiDatabaseIndexedDb();
                const opened = await openProjectWithCachedStereoClip(scope);

                const save = await startSaveHeldInPreflight(opened, scope);
                opened.renameTrack(opened.track.id, 'Edited during the save window');
                save.release();

                expect(await save.saving).toBe(false);
                expect(opened.projectStore.value?.dirty).toBe(true);
                expect(opened.persistenceFailures()).toEqual([]);
                expect(opened.notifications.filter(({ message }) => message === SAVE_FAILED_NOTICE)).toEqual([]);
                expect(opened.supersededWarnings()).toBe(1);
            }),
        CASE_TIMEOUT_MS
    );

    it(
        'abandons a Worker materialization as soon as an edit lands, then saves the latest revision (#7500)',
        () =>
            runIsolatedCase(async (scope) => {
                const indexedDb = installMultiDatabaseIndexedDb();
                const opened = await openProjectWithCachedStereoClip(scope);
                const workerFinished = Promise.withResolvers<void>();
                const editChecked = Promise.withResolvers<void>();
                scope.onCancel(() => workerFinished.resolve());
                const worker = await stubSlowMaterializationWorker(
                    async ({ signal, afterTask }) => {
                        afterTask(() => {
                            // Detect publishes its markers while the Worker still materializes the save's rows.
                            opened.renameTrack(opened.track.id, 'Edited while the Worker materialized');
                            afterEditFrame(() => afterTask(() => editChecked.resolve()), scope.signal);
                        });
                        await Promise.race([workerFinished.promise, rejectWhenAborted(signal)]);
                    },
                    1,
                    scope.signal
                );

                const saving = scope.track(opened.project.saveProject());
                // The Worker has not answered, so only the edit itself can have told the save to stop waiting for it.
                await awaitWorkerAbortAfterEdit(
                    worker.requestAborted,
                    saving,
                    editChecked.promise,
                    () => workerFinished.resolve(),
                    scope.signal
                );
                expect(worker.signals[0]?.aborted).toBe(true);
                workerFinished.resolve();

                expect(await saving).toBe(true);
                // One abandoned Worker request, then one retry that materializes and saves the edit.
                expect(worker.signals).toHaveLength(1);
                expect(worker.attempts()).toBe(2);
                expect(worker.materializedAttempts()).toEqual([2]);
                expect(opened.persistenceFailures()).toEqual([]);
                expect(opened.saveProjectActionErrors()).toEqual([]);
                expect(opened.notifications.filter(({ message }) => message === SAVE_FAILED_NOTICE)).toEqual([]);
                expect(opened.projectStore.value?.dirty).toBe(false);
                expect(savedTrackNames(indexedDb, opened)).toEqual(['Edited while the Worker materialized']);
            }),
        CASE_TIMEOUT_MS
    );

    it(
        'keeps the latest edit dirty without a failed-save notice after every background preparation is superseded',
        () =>
            runIsolatedCase(async (scope) => {
                const indexedDb = installMultiDatabaseIndexedDb();
                const opened = await openProjectWithCachedStereoClip(scope);
                const [{ executeAppAction }, { captureProjectRevision }, { trackStore }] = await Promise.all([
                    import('#/modules/Command/useCases'),
                    import('#/modules/CrdtDocument/useCases'),
                    import('#/modules/Arrangement/stores'),
                ]);
                scope.throwIfAborted();
                expect(await scope.track(opened.project.saveProject())).toBe(true);
                expect(opened.projectStore.value?.dirty).toBe(false);
                expect(savedTrackNames(indexedDb, opened)).toEqual(['Close Drums']);

                const savedRevision = captureProjectRevision();
                await scope.track(
                    executeAppAction({
                        type: 'renameTrack',
                        payload: { trackId: opened.track.id, name: 'Edited before background preparation' },
                    })
                );
                opened.project.markDirty();
                const initialEditRevision = captureProjectRevision();
                expect(initialEditRevision).not.toBe(savedRevision);
                expect(trackStore.value?.tracks.find((track) => track.id === opened.track.id)?.name).toBe(
                    'Edited before background preparation'
                );
                expect(opened.projectStore.value?.dirty).toBe(true);
                expect(savedTrackNames(indexedDb, opened)).toEqual(['Close Drums']);

                const committedRevisions: string[] = [];
                const edits: Promise<void>[] = [];
                const worker = await stubSlowMaterializationWorker(
                    ({ signal, attempt, afterTask }) =>
                        awaitAbortAfterEdit(
                            signal,
                            afterTask,
                            () => {
                                const name = `Edit during attempt ${attempt}`;
                                const edit = scope.track(
                                    executeAppAction(
                                        {
                                            type: 'renameTrack',
                                            payload: { trackId: opened.track.id, name },
                                        },
                                        {
                                            onCommitted: () => {
                                                committedRevisions.push(captureProjectRevision());
                                            },
                                        }
                                    )
                                );
                                edits.push(edit);
                                return edit;
                            },
                            scope.signal
                        ),
                    3,
                    scope.signal
                );

                expect(await scope.track(opened.project.saveProject())).toBe(false);
                await scope.wait(Promise.all(edits));

                expect(worker.attempts()).toBe(3);
                expect(worker.signals.map((signal) => signal.aborted)).toEqual([true, true, true]);
                expect(worker.materializedAttempts()).toEqual([]);
                expect(committedRevisions).toHaveLength(3);
                expect(new Set([initialEditRevision, ...committedRevisions]).size).toBe(4);
                expect(trackStore.value?.tracks.find((track) => track.id === opened.track.id)?.name).toBe(
                    'Edit during attempt 3'
                );
                expect(opened.projectStore.value?.dirty).toBe(true);
                expect(writtenTrackNames(indexedDb, opened)).toEqual([['Close Drums']]);
                expect(savedTrackNames(indexedDb, opened)).toEqual(['Close Drums']);
                expect(opened.saveProjectActionErrors()).toEqual([]);
                expect(
                    opened.notifications.filter(({ message }) => message === SAVE_FAILED_NOTICE),
                    'superseded background preparations must not report Save failed'
                ).toEqual([]);

                scope.throwIfAborted();
                expect(await scope.track(opened.project.saveProject())).toBe(true);
                expect(worker.attempts()).toBe(4);
                expect(worker.materializedAttempts()).toEqual([4]);
                expect(opened.projectStore.value?.dirty).toBe(false);
                expect(savedTrackNames(indexedDb, opened)).toEqual(['Edit during attempt 3']);
                expect(writtenTrackNames(indexedDb, opened)).toEqual([['Close Drums'], ['Edit during attempt 3']]);
            }),
        CASE_TIMEOUT_MS
    );

    it(
        'fails with a notice once an edit lands during every allowed explicit Save preparation (#7566)',
        () =>
            runIsolatedCase(async (scope) => {
                installMultiDatabaseIndexedDb();
                const opened = await openProjectWithCachedStereoClip(scope);
                const worker = await stubSlowMaterializationWorker(
                    ({ signal, attempt, afterTask }) =>
                        awaitAbortAfterEdit(
                            signal,
                            afterTask,
                            () => {
                                opened.renameTrack(opened.track.id, `Edit during attempt ${attempt}`);
                            },
                            scope.signal
                        ),
                    3,
                    scope.signal
                );

                expect(await scope.track(opened.project.saveProject({ requestFolderSelection: true }))).toBe(false);

                expect(worker.attempts()).toBe(3);
                expect(worker.signals.map((signal) => signal.aborted)).toEqual([true, true, true]);
                expect(worker.materializedAttempts()).toEqual([]);
                expect(opened.saveProjectActionErrors()).toEqual([]);
                expect(opened.persistenceFailures()).toEqual(['Project kept changing during Save preparation']);
                expect(opened.notifications).toContainEqual({ message: SAVE_FAILED_NOTICE, level: 'error' });
            }),
        CASE_TIMEOUT_MS
    );

    it(
        'keeps waiting for the Worker when a watched store is set to the value it already holds',
        () =>
            runIsolatedCase(async (scope) => {
                installMultiDatabaseIndexedDb();
                const opened = await openProjectWithCachedStereoClip(scope);
                const workerFinished = Promise.withResolvers<void>();
                const sameValueSet = Promise.withResolvers<void>();
                scope.onCancel(() => workerFinished.resolve());
                const worker = await stubSlowMaterializationWorker(
                    async ({ signal, afterTask }) => {
                        afterTask(() => {
                            opened.projectStore.set(opened.projectStore.value);
                            sameValueSet.resolve();
                        });
                        await Promise.race([workerFinished.promise, rejectWhenAborted(signal)]);
                    },
                    1,
                    scope.signal
                );

                const saving = scope.track(opened.project.saveProject());
                await awaitBeforeSaveSettles(sameValueSet.promise, saving, 'the same-value store set', scope.signal);
                expect(worker.signals[0]?.aborted).toBe(false);
                workerFinished.resolve();

                // The stub cannot supply a real Worker answer, so the first attempt ends at materialization; it must
                // get that far, with no second attempt, because the same-value set left its inputs current.
                await saving;
                expect(worker.signals).toHaveLength(1);
                expect(worker.attempts()).toBe(1);
                expect(worker.materializedAttempts()).toEqual([1]);
            }),
        CASE_TIMEOUT_MS
    );

    it(
        'never materializes a stale Worker answer and saves the edit that made it stale',
        () =>
            runIsolatedCase(async (scope) => {
                const indexedDb = installMultiDatabaseIndexedDb();
                const opened = await openProjectWithCachedStereoClip(scope);
                const worker = await stubSlowMaterializationWorker(
                    async ({ afterTask }) => {
                        afterTask(() => {
                            opened.renameTrack(opened.track.id, 'Edited after admission');
                        });
                        // The Worker answers although the edit already made that answer stale.
                        await scope.wait(new Promise<void>((resolve) => afterTask(resolve)));
                    },
                    1,
                    scope.signal
                );

                expect(await scope.track(opened.project.saveProject())).toBe(true);

                // The first answer is never materialized; the retry materializes against the edit.
                expect(worker.signals).toHaveLength(1);
                expect(worker.attempts()).toBe(2);
                expect(worker.materializedAttempts()).toEqual([2]);
                expect(opened.persistenceFailures()).toEqual([]);
                expect(opened.saveProjectActionErrors()).toEqual([]);
                expect(opened.notifications.filter(({ message }) => message === SAVE_FAILED_NOTICE)).toEqual([]);
                expect(opened.projectStore.value?.dirty).toBe(false);
                expect(savedTrackNames(indexedDb, opened)).toEqual(['Edited after admission']);
            }),
        CASE_TIMEOUT_MS
    );

    it.each([
        {
            changed: 'the project',
            change: (opened: OpenedProject) => {
                opened.project.renameProject('Renamed during preparation');
            },
        },
        {
            changed: 'the arrangements',
            change: (_opened: OpenedProject, arrangementStore: ArrangementStore) => {
                const current = arrangementStore.value!;
                arrangementStore.set({
                    ...current,
                    arrangements: current.arrangements.map((row) =>
                        row.id === current.activeArrangementId ? { ...row, name: 'Renamed during preparation' } : row
                    ),
                });
            },
        },
    ])(
        'abandons the Worker request when only $changed changes, then saves the latest value',
        ({ change }) =>
            runIsolatedCase(async (scope) => {
                installMultiDatabaseIndexedDb();
                const opened = await openProjectWithCachedStereoClip(scope);
                const { arrangementStore } = await import('../../../../stores/arrangementStore');
                scope.throwIfAborted();
                const workerFinished = Promise.withResolvers<void>();
                const editChecked = Promise.withResolvers<void>();
                scope.onCancel(() => workerFinished.resolve());
                const worker = await stubSlowMaterializationWorker(
                    async ({ signal, afterTask }) => {
                        afterTask(() => {
                            change(opened, arrangementStore);
                            afterEditFrame(() => afterTask(() => editChecked.resolve()), scope.signal);
                        });
                        await Promise.race([workerFinished.promise, rejectWhenAborted(signal)]);
                    },
                    1,
                    scope.signal
                );

                const saving = scope.track(opened.project.saveProject());
                await awaitWorkerAbortAfterEdit(
                    worker.requestAborted,
                    saving,
                    editChecked.promise,
                    () => workerFinished.resolve(),
                    scope.signal
                );
                expect(worker.signals[0]?.aborted).toBe(true);
                workerFinished.resolve();

                expect(await saving).toBe(true);
                expect(worker.attempts()).toBe(2);
                expect(worker.materializedAttempts()).toEqual([2]);
                expect(opened.persistenceFailures()).toEqual([]);
            }),
        CASE_TIMEOUT_MS
    );

    it(
        'abandons the Worker request in the next task when only a project key outside the document changes',
        () =>
            runIsolatedCase(async (scope) => {
                installMultiDatabaseIndexedDb();
                const opened = await openProjectWithCachedStereoClip(scope);
                const workerFinished = Promise.withResolvers<void>();
                scope.onCancel(() => workerFinished.resolve());
                let abortedOneTaskLater: boolean | undefined;
                const checkedOneTaskLater = Promise.withResolvers<void>();
                const worker = await stubSlowMaterializationWorker(
                    async ({ signal, afterTask }) => {
                        afterTask(() => {
                            // `dirty` is not stored in the document, so no document change announces this edit.
                            const current = opened.projectStore.value!;
                            opened.projectStore.set({ ...current, dirty: !current.dirty });
                            afterTask(() => {
                                abortedOneTaskLater = signal.aborted;
                                checkedOneTaskLater.resolve();
                            });
                        });
                        await Promise.race([workerFinished.promise, rejectWhenAborted(signal)]);
                    },
                    1,
                    scope.signal
                );

                const saving = scope.track(opened.project.saveProject());
                await awaitBeforeSaveSettles(
                    checkedOneTaskLater.promise,
                    saving,
                    'the next-task abort check',
                    scope.signal
                );
                workerFinished.resolve();

                expect(abortedOneTaskLater).toBe(true);
                expect(await saving).toBe(true);
                expect(worker.attempts()).toBe(2);
                expect(worker.materializedAttempts()).toEqual([2]);
                expect(opened.persistenceFailures()).toEqual([]);
            }),
        CASE_TIMEOUT_MS
    );

    it(
        'holds the CRDT and project store subscriptions while the Worker request is open, and releases them after',
        () =>
            runIsolatedCase(async (scope) => {
                installMultiDatabaseIndexedDb();
                const opened = await openProjectWithCachedStereoClip(scope);
                const subscriptions = await countCrdtChangeSubscriptions();
                scope.throwIfAborted();
                const before = subscriptions.active();
                let heldDuringRequest = 0;
                await stubSlowMaterializationWorker(
                    () => {
                        heldDuringRequest = subscriptions.active();
                        return Promise.reject(new Error('Worker failed'));
                    },
                    1,
                    scope.signal
                );

                expect(await scope.track(opened.project.saveProject())).toBe(false);

                expect(heldDuringRequest).toBe(before + 2);
                expect(subscriptions.active()).toBe(before);
            }),
        CASE_TIMEOUT_MS
    );

    it(
        'abandons the Worker request when a warp state is written, then saves the latest state (#7500)',
        () =>
            runIsolatedCase(async (scope) => {
                const indexedDb = installMultiDatabaseIndexedDb();
                const opened = await openProjectWithCachedStereoClip(scope);
                const { getWarpState, setWarpState } = await import('#/modules/Arrangement/stores');
                scope.throwIfAborted();
                const enabled = !getWarpState(opened.clip.id).enabled;
                const workerFinished = Promise.withResolvers<void>();
                const editChecked = Promise.withResolvers<void>();
                scope.onCancel(() => workerFinished.resolve());
                const worker = await stubSlowMaterializationWorker(
                    async ({ signal, afterTask }) => {
                        afterTask(() => {
                            // Elastic Detect commits its markers through the warp state store.
                            setWarpState(opened.clip.id, { ...getWarpState(opened.clip.id), enabled });
                            afterEditFrame(() => afterTask(() => editChecked.resolve()), scope.signal);
                        });
                        await Promise.race([workerFinished.promise, rejectWhenAborted(signal)]);
                    },
                    1,
                    scope.signal
                );

                const saving = scope.track(opened.project.saveProject());
                await awaitWorkerAbortAfterEdit(
                    worker.requestAborted,
                    saving,
                    editChecked.promise,
                    () => workerFinished.resolve(),
                    scope.signal
                );
                expect(worker.signals[0]?.aborted).toBe(true);
                workerFinished.resolve();

                expect(await saving).toBe(true);
                expect(worker.attempts()).toBe(2);
                expect(worker.materializedAttempts()).toEqual([2]);
                expect(opened.persistenceFailures()).toEqual([]);
                expect(savedWarpEnabled(indexedDb, opened)).toBe(enabled);
            }),
        CASE_TIMEOUT_MS
    );

    it.each([
        {
            outcome: 'an answered request',
            behaviour: async () => undefined,
            // Only a real Worker answer lets materialization complete; the subscriptions must still be released.
            failure: 'Prospective mutation Worker has not completed',
        },
        {
            outcome: 'a failed request',
            behaviour: () => Promise.reject(new Error('Worker failed')),
            failure: 'Worker failed',
        },
    ])(
        'leaves no watched store subscribed after $outcome',
        ({ behaviour, failure }) =>
            runIsolatedCase(async (scope) => {
                installMultiDatabaseIndexedDb();
                const opened = await openProjectWithCachedStereoClip(scope);
                const subscriptions = await countCrdtChangeSubscriptions();
                scope.throwIfAborted();
                const worker = await stubSlowMaterializationWorker(behaviour, 1, scope.signal);
                const before = subscriptions.active();

                const result = await scope.track(opened.project.saveProject());

                expect(opened.persistenceFailures()).toEqual([failure]);
                expect(result).toBe(false);
                expect(worker.signals).toHaveLength(1);
                expect(worker.attempts()).toBe(1);
                expect(subscriptions.active()).toBe(before);
            }),
        CASE_TIMEOUT_MS
    );

    it(
        'leaves no watched store subscribed after an edit aborted the request',
        () =>
            runIsolatedCase(async (scope) => {
                installMultiDatabaseIndexedDb();
                const opened = await openProjectWithCachedStereoClip(scope);
                const subscriptions = await countCrdtChangeSubscriptions();
                scope.throwIfAborted();
                const worker = await stubSlowMaterializationWorker(
                    ({ signal, afterTask }) =>
                        awaitAbortAfterEdit(
                            signal,
                            afterTask,
                            () => {
                                opened.renameTrack(opened.track.id, 'Edited while the Worker materialized');
                            },
                            scope.signal
                        ),
                    1,
                    scope.signal
                );
                const before = subscriptions.active();

                expect(await scope.track(opened.project.saveProject())).toBe(true);

                expect(worker.signals[0]?.aborted).toBe(true);
                expect(worker.attempts()).toBe(2);
                expect(subscriptions.active()).toBe(before);
            }),
        CASE_TIMEOUT_MS
    );

    it(
        'writes the named snapshot once when the save reaches that write later than the retired poll window',
        () =>
            runIsolatedCase(async (scope) => {
                const indexedDb = installMultiDatabaseIndexedDb();
                const opened = await openProjectWithCachedStereoClip(scope);

                const save = await startSaveSlowerThanRetiredPoll(opened, indexedDb, scope);
                expect(writtenTrackNames(indexedDb, opened)).toEqual([]);
                save.release();

                expect(await save.saving).toBe(true);
                expect(writtenTrackNames(indexedDb, opened)).toEqual([['Close Drums']]);
                expect(opened.projectStore.value?.dirty).toBe(false);
                expect(opened.persistenceFailures()).toEqual([]);
            }),
        CASE_TIMEOUT_MS
    );

    it(
        'keeps an edit made while a late explicit Save writes, and writes it once with the next save',
        () =>
            runIsolatedCase(async (scope) => {
                const indexedDb = installMultiDatabaseIndexedDb();
                const opened = await openProjectWithCachedStereoClip(scope);

                const save = await startSaveSlowerThanRetiredPoll(opened, indexedDb, scope, {
                    requestFolderSelection: true,
                });
                opened.renameTrack(opened.track.id, 'Edited during the late save');
                save.release();

                expect(await save.saving).toBe(false);
                expect(opened.notifications).toContainEqual({ message: SAVE_FAILED_NOTICE, level: 'error' });
                expect(opened.projectStore.value?.dirty).toBe(true);
                expect(writtenTrackNames(indexedDb, opened)).toEqual([['Close Drums']]);

                scope.throwIfAborted();
                expect(await scope.track(opened.project.saveProject())).toBe(true);
                expect(opened.projectStore.value?.dirty).toBe(false);
                expect(writtenTrackNames(indexedDb, opened)).toEqual([
                    ['Close Drums'],
                    ['Edited during the late save'],
                ]);
            }),
        CASE_TIMEOUT_MS
    );

    it(
        'refuses a different PCM replacing a required buffer during the snapshot write',
        () =>
            runIsolatedCase(async (scope) => {
                const indexedDb = installMultiDatabaseIndexedDb();
                const opened = await openProjectWithCachedStereoClip(scope);

                const save = await startSaveHeldAtSnapshotWrite(opened, indexedDb, scope);
                opened.cacheAudioBuffer({
                    buffer: stereoBuffer([0.9, 0.9, 0.9], [0.8, 0.8, 0.8]),
                    bufferId: opened.bufferId,
                });
                save.release();

                expect(await save.saving).toBe(false);
                expect(opened.projectStore.value?.dirty).toBe(true);
                expect(opened.persistenceFailures()).toEqual([
                    `${REFUSAL_PREFIX}: the required audio durability receipt is no longer current`,
                ]);
            }),
        CASE_TIMEOUT_MS
    );

    it(
        'refuses a required runtime entry evicted during the snapshot write',
        () =>
            runIsolatedCase(async (scope) => {
                const indexedDb = installMultiDatabaseIndexedDb();
                const opened = await openProjectWithCachedStereoClip(scope);

                const save = await startSaveHeldAtSnapshotWrite(opened, indexedDb, scope);
                opened.audioBufferCache.remove(opened.bufferId);
                save.release();

                expect(await save.saving).toBe(false);
                expect(opened.projectStore.value?.dirty).toBe(true);
                expect(opened.persistenceFailures()).toEqual([
                    `${REFUSAL_PREFIX}: the required audio durability receipt is no longer current`,
                ]);
            }),
        CASE_TIMEOUT_MS
    );

    it(
        'refuses a project identity change during the snapshot write',
        () =>
            runIsolatedCase(async (scope) => {
                const indexedDb = installMultiDatabaseIndexedDb();
                const opened = await openProjectWithCachedStereoClip(scope);

                const save = await startSaveHeldAtSnapshotWrite(opened, indexedDb, scope);
                opened.projectStore.set({ ...opened.projectStore.value!, createdAt: CREATED_AT + 1 });
                save.release();

                expect(await save.saving).toBe(false);
                expect(opened.persistenceFailures()).toEqual([
                    `${REFUSAL_PREFIX}: the project creation identity changed`,
                ]);
            }),
        CASE_TIMEOUT_MS
    );

    it(
        'keeps the later edit dirty without a failed-save notice when a background snapshot is superseded',
        () =>
            runIsolatedCase(async (scope) => {
                const indexedDb = installMultiDatabaseIndexedDb();
                const opened = await openProjectWithCachedStereoClip(scope);

                const save = await startSaveHeldAtSnapshotWrite(opened, indexedDb, scope);
                opened.renameTrack(opened.track.id, 'Edited during the background snapshot write');
                save.release();

                expect(await save.saving).toBe(false);
                expect(opened.projectStore.value?.dirty).toBe(true);
                expect(savedTrackNames(indexedDb, opened)).toEqual(['Close Drums']);
                expect(opened.notifications.filter(({ message }) => message === SAVE_FAILED_NOTICE)).toEqual([]);
                expect(opened.persistenceFailures()).toEqual([]);
                expect(opened.supersededWarnings()).toBe(1);

                scope.throwIfAborted();
                expect(await scope.track(opened.project.saveProject())).toBe(true);
                expect(opened.projectStore.value?.dirty).toBe(false);
                expect(savedTrackNames(indexedDb, opened)).toEqual(['Edited during the background snapshot write']);
            }),
        CASE_TIMEOUT_MS
    );

    it(
        'still reports Save failed when an edit supersedes an explicit user Save',
        () =>
            runIsolatedCase(async (scope) => {
                const indexedDb = installMultiDatabaseIndexedDb();
                const opened = await openProjectWithCachedStereoClip(scope);

                const save = await startSaveHeldAtSnapshotWrite(opened, indexedDb, scope, {
                    requestFolderSelection: true,
                });
                opened.renameTrack(opened.track.id, 'Edited during the explicit save');
                save.release();

                expect(await save.saving).toBe(false);
                expect(opened.projectStore.value?.dirty).toBe(true);
                expect(opened.notifications).toContainEqual({ message: SAVE_FAILED_NOTICE, level: 'error' });
                expect(opened.persistenceFailures()).toEqual([`${REFUSAL_PREFIX}: the project revision moved`]);
            }),
        CASE_TIMEOUT_MS
    );

    it(
        'still reports Save failed when a background save hits a persistent storage failure',
        () =>
            runIsolatedCase(async (scope) => {
                installMultiDatabaseIndexedDb();
                const opened = await openProjectWithCachedStereoClip(scope);
                const crdt = await import('#/modules/CrdtDocument/useCases');
                scope.throwIfAborted();
                vi.spyOn(crdt, 'persistCrdtProject').mockRejectedValueOnce(new Error('IndexedDB storage write failed'));

                expect(await scope.track(opened.project.saveProject())).toBe(false);
                expect(opened.projectStore.value?.dirty).toBe(true);
                expect(opened.notifications).toContainEqual({ message: SAVE_FAILED_NOTICE, level: 'error' });
                expect(opened.persistenceFailures()).toEqual(['IndexedDB storage write failed']);
            }),
        CASE_TIMEOUT_MS
    );

    it(
        'still reports Save failed when a background snapshot is refused for a stale audio receipt',
        () =>
            runIsolatedCase(async (scope) => {
                const indexedDb = installMultiDatabaseIndexedDb();
                const opened = await openProjectWithCachedStereoClip(scope);

                const save = await startSaveHeldAtSnapshotWrite(opened, indexedDb, scope);
                opened.audioBufferCache.remove(opened.bufferId);
                save.release();

                expect(await save.saving).toBe(false);
                expect(opened.projectStore.value?.dirty).toBe(true);
                expect(opened.notifications).toContainEqual({ message: SAVE_FAILED_NOTICE, level: 'error' });
                expect(opened.persistenceFailures()).toEqual([
                    `${REFUSAL_PREFIX}: the required audio durability receipt is no longer current`,
                ]);
            }),
        CASE_TIMEOUT_MS
    );
});
