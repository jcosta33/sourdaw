import { logger } from '#/infra/logger/appLogger';
import { batchStoreUpdates } from '#/infra/store/createStore';
import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { rearmInputMonitoring } from '#/modules/Arrangement/useCases';
import {
    clearRuntimeCachedAudioBuffers,
    forgetProjectLatchedPedals,
    getAudioContext,
    importCachedAudioBuffers,
    prepareCachedAudioBuffersFromIdb,
    resetAudioGraph,
} from '#/modules/AudioEngine/useCases';
import { clearUndoHistory } from '#/modules/Command/useCases';
import { compactProject, projectActionHistoryToStore, startCrdtAutoSave } from '#/modules/CrdtDocument/useCases';
import { settleProjectSwitchPluginTeardown, unloadPluginsBeforeProjectSwitch } from '#/modules/PluginHost/useCases';
import { ensureTrackStrips, stopPlayback } from '#/modules/Transport/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { createDefaultProductionBrief } from '../../../models/ProductionBrief';
import { projectLoadFailureStore } from '../../../stores/projectLoadFailureStore';
import { projectStore } from '../../../stores/projectStore';
import { finishProjectLoading } from '../../finishProjectLoading';

import { setAutoSaveHandle } from './autoSaveHandle';
import { collectProjectAudioBufferIds } from './collectProjectAudioBufferIds';
import { hydrateArrangementStoreFromProjectData } from './hydrateArrangementStoreFromProjectData';
import { hydrateModuleStoresFromProjectData } from './hydrateModuleStoresFromProjectData';
import { markOutgoingProjectDirtyAfterAbort } from './markOutgoingProjectDirtyAfterAbort';
import { markProjectDurabilityPending } from './markProjectDurabilityPending';
import {
    resetCrdtProjectWithTransportStopped,
    type OutgoingProjectDisposition,
    type ReplacedProject,
} from './resetCrdtProjectWithTransportStopped';
import { resetModuleStoresToDefault } from './resetModuleStoresToDefault';
import { retainedProjectTransition } from './retainedProjectTransition';
import { projectLoadEpoch, type ProjectLoadTransaction } from './runProjectLoadTransaction';
import { stopActiveAutoSave } from './stopActiveAutoSave';
import { verifyAudioBufferReferences } from './verifyAudioBufferReferences';

import type { HydratableProjectData } from './isHydratableProjectData';

type ReplaceProjectDataInput = {
    // May be async: post-commit persistence is an observed IndexedDB
    // transaction, and a rejected one must degrade the load rather than escape
    // as an unhandled rejection.
    afterCommit?: () => void | Promise<void>;
    context: 'applyImportedProjectData' | 'loadRecentProject';
    data: HydratableProjectData;
    /** Buffers an importer already decoded, keyed by buffer id — staged and
     * persisted through the same candidate as the embedded ones. */
    decodedAudioBuffers?: Record<string, AudioBuffer>;
    /** `discard` when the replacement exists to drop the outgoing project's unsaved state. */
    outgoingProject?: OutgoingProjectDisposition;
    /** External authority that must remain current until this load switches project truth. */
    shouldProceed?: () => boolean;
    transaction: ProjectLoadTransaction;
};

type ProjectReplacementResult =
    | { status: 'aborted' }
    | { status: 'committed'; degraded: boolean; durable: boolean }
    /** The authority switch happened and then the load threw: the incoming
     * project never arrived and the previous one is already gone. Distinct from
     * `aborted`, which means the previous session is still there. */
    | { status: 'failed' };

type ReplacementContext = ReplaceProjectDataInput['context'];
type PreparedEmbeddedAudioBuffers = NonNullable<Awaited<ReturnType<typeof importCachedAudioBuffers>>>;
type PreparedStoredAudioBuffers = NonNullable<Awaited<ReturnType<typeof prepareCachedAudioBuffersFromIdb>>>;
type PreparedReplacementAudio = {
    preparedEmbeddedBuffers: PreparedEmbeddedAudioBuffers;
    preparedStoredBuffers: PreparedStoredAudioBuffers;
    referencedIds: string[];
};

function logPreparationFailure(context: ReplacementContext, error: unknown): void {
    logger.error(new Error(`[${context}] Project replacement preparation failed`, { cause: error }));
}

function createCommittedStepRunner(
    context: ReplacementContext,
    onError: () => void
): (step: string, operation: () => void) => void {
    return (step, operation) => {
        try {
            operation();
        } catch (error) {
            onError();
            logger.error(
                new Error(`[${context}] Committed project replacement failed during ${step}`, { cause: error })
            );
        }
    };
}

async function prepareReplacementAudioBuffers(input: {
    context: ReplacementContext;
    data: HydratableProjectData;
    decodedAudioBuffers: Record<string, AudioBuffer> | undefined;
    isCurrent: () => boolean;
    canProceed: () => boolean;
}): Promise<{ status: 'aborted'; cancelStored?: () => void } | ({ status: 'ready' } & PreparedReplacementAudio)> {
    const { context, data, decodedAudioBuffers, isCurrent, canProceed } = input;
    let preparedEmbeddedBuffers: PreparedEmbeddedAudioBuffers;
    let preparedStoredBuffers: Awaited<ReturnType<typeof prepareCachedAudioBuffersFromIdb>>;
    let referencedIds: string[];
    try {
        const audioContext = getAudioContext();
        const embeddedAudioBuffers = data.audioBuffers ?? {};
        referencedIds = collectProjectAudioBufferIds({ data });
        const embeddedBufferIds = new Set([
            ...Object.keys(embeddedAudioBuffers),
            ...Object.keys(decodedAudioBuffers ?? {}),
        ]);
        const embeddedCandidate = await importCachedAudioBuffers({
            audioContext,
            buffers: embeddedAudioBuffers,
            decodedBuffers: decodedAudioBuffers,
            cacheIds: referencedIds,
            shouldContinue: isCurrent,
        });
        if (!embeddedCandidate) {
            return { status: 'aborted' };
        }
        preparedEmbeddedBuffers = embeddedCandidate;

        preparedStoredBuffers = await prepareCachedAudioBuffersFromIdb({
            audioContext,
            bufferIds: referencedIds.filter((id) => !embeddedBufferIds.has(id)),
            shouldContinue: isCurrent,
        });
    } catch (error) {
        logPreparationFailure(context, error);
        return { status: 'aborted' };
    }

    if (!preparedStoredBuffers || !canProceed()) {
        return { status: 'aborted', cancelStored: preparedStoredBuffers?.cancel };
    }

    return { status: 'ready', preparedEmbeddedBuffers, preparedStoredBuffers, referencedIds };
}

async function teardownRuntimeForProjectSwitch(
    context: ReplacementContext,
    canProceed: () => boolean
): Promise<{ status: 'aborted' } | { status: 'ready'; releaseRuntimeTransition: () => void }> {
    const releaseRuntimeTransition = await projectLoadEpoch.acquireRuntimeTransition();
    try {
        await stopPlayback();
        if (!canProceed()) {
            releaseRuntimeTransition();
            return { status: 'aborted' };
        }
        retainedProjectTransition.runWithoutOutgoingEditTracking(resetAudioGraph);
        await unloadPluginsBeforeProjectSwitch();
        if (!canProceed()) {
            restorePreviousAudioGraph(context);
            releaseRuntimeTransition();
            return { status: 'aborted' };
        }
        return { status: 'ready', releaseRuntimeTransition };
    } catch (error) {
        logPreparationFailure(context, error);
        restorePreviousAudioGraph(context);
        releaseRuntimeTransition();
        return { status: 'aborted' };
    }
}

async function commitHydratedProjectStores(
    context: ReplacementContext,
    data: HydratableProjectData,
    { preparedEmbeddedBuffers, preparedStoredBuffers, referencedIds }: PreparedReplacementAudio
): Promise<{ degraded: boolean }> {
    let degraded = false;
    const runCommittedStep = createCommittedStepRunner(context, () => {
        degraded = true;
    });

    try {
        try {
            await clearRuntimeCachedAudioBuffers({ retainedIds: referencedIds });
        } catch (error) {
            degraded = true;
            logger.error(new Error(`[${context}] Committed native material retirement failed`, { cause: error }));
        }
        // Notification coalescing only: each write remains independently fallible
        // and is guarded so one owner failure cannot prevent later owner steps.
        batchStoreUpdates(() => {
            runCommittedStep('stored audio buffer publication', preparedStoredBuffers.publish);
            runCommittedStep('embedded audio buffer publication', preparedEmbeddedBuffers.publish);
            runCommittedStep('module store reset', resetModuleStoresToDefault);
            runCommittedStep('arrangement hydration', () =>
                hydrateArrangementStoreFromProjectData({ data, preserveSavedArrangements: true })
            );
            runCommittedStep('module store hydration', () => hydrateModuleStoresFromProjectData(data));
            runCommittedStep('project metadata publication', () =>
                projectStore.set({
                    projectId: data.meta.projectId,
                    name: data.meta.name,
                    createdAt: data.meta.createdAt,
                    updatedAt: data.meta.updatedAt,
                    keyRoot: data.meta.keyRoot,
                    scaleName: data.meta.scaleName,
                    tuning: data.meta.tuning,
                    productionBrief: data.meta.productionBrief ?? createDefaultProductionBrief(data.meta.createdAt),
                    dirty: false,
                    identityMigrationPending: false,
                    // Loaded from storage, so the identity is already durable —
                    // no initial-persistence barrier applies to this activation.
                    identityPersistencePending: false,
                    // Still loading: `batchStoreUpdates` defers subscriber
                    // notification to the end of the batch, so the hydration
                    // writes above have not reached their subscribers yet. The
                    // dirty tracker is one of them, and it reads this flag to
                    // tell a load apart from an edit (audit M-011). Cleared
                    // below, once the flush has drained.
                    loading: true,
                    initialized: true,
                })
            );
            runCommittedStep('audio buffer verification', verifyAudioBufferReferences);
            runCommittedStep('undo history reset', clearUndoHistory);
            // Hydration and metadata publication enqueue CRDT-backed store writes.
            // Drain them while `loading` is still true so their terminal projection
            // cannot mark an unedited loaded project dirty when `compactProject()`
            // or a later animation frame flushes them (#8460).
            runCommittedStep('hydrated Automerge storage write drain', flushAutomergeStorageWrites);
        });
    } catch (error) {
        degraded = true;
        logger.error(
            new Error(`[${context}] Committed project replacement notification flush failed`, { cause: error })
        );
    } finally {
        // The batch has flushed; every hydration subscriber has run. The load
        // is over only now, so the module that owns that transition says so.
        //
        // In `finally` because this is the only write that clears `loading`,
        // and the `catch` above exists precisely because the flush is modelled
        // as fallible. A throw there must not leave the session stuck loading
        // with dirty tracking dead — the same end state the abort paths guard.
        runCommittedStep('project load completion', finishProjectLoading);
    }

    return { degraded };
}

async function persistCommittedProjectBuffers(
    context: ReplacementContext,
    preparedEmbeddedBuffers: PreparedEmbeddedAudioBuffers,
    afterCommit?: () => void | Promise<void>
): Promise<boolean> {
    let degraded = false;
    if (afterCommit) {
        try {
            await afterCommit();
        } catch (error) {
            degraded = true;
            logger.error(
                new Error(`[${context}] Committed project replacement failed during post-commit persistence`, {
                    cause: error,
                })
            );
        }
    }

    try {
        if (!(await preparedEmbeddedBuffers.persist())) {
            degraded = true;
            logger.error(new Error(`[${context}] Committed embedded audio buffer persistence failed`));
        }
    } catch (error) {
        degraded = true;
        logger.error(new Error(`[${context}] Committed embedded audio buffer persistence threw`, { cause: error }));
    }

    return degraded;
}

async function settleCommittedProjectPersistence(input: {
    context: ReplacementContext;
    afterCommit: (() => void | Promise<void>) | undefined;
    preparedEmbeddedBuffers: PreparedEmbeddedAudioBuffers;
    initialDegraded: boolean;
    isCurrent: () => boolean;
    finalizeProjectReset: () => Promise<boolean>;
}): Promise<{ degraded: boolean; durable: boolean }> {
    const { context, afterCommit, preparedEmbeddedBuffers, initialDegraded, isCurrent, finalizeProjectReset } = input;
    const persistDegraded = await persistCommittedProjectBuffers(context, preparedEmbeddedBuffers, afterCommit);
    let degraded = initialDegraded || persistDegraded;
    const runCommittedStep = createCommittedStepRunner(context, () => {
        degraded = true;
    });

    let compacted = false;
    if (isCurrent()) {
        try {
            await compactProject();
            compacted = true;
        } catch (error) {
            degraded = true;
            logger.error(new Error(`[${context}] Initial CRDT snapshot persistence failed`, { cause: error }));
        }
    }

    // The durability lifecycle starts only once the reset is finalized: until
    // then the loaded project is not the durable one, and an autosave
    // compacting it would move the authority past the one the reset recorded.
    const finalized = await finalizeProjectReset();
    const durable = compacted && finalized;
    if (!durable && isCurrent()) {
        runCommittedStep('project durability pending', markProjectDurabilityPending);
    }

    if (durable && isCurrent()) {
        runCommittedStep('CRDT durability lifecycle start', () => setAutoSaveHandle(startCrdtAutoSave()));
    }

    if (degraded && isCurrent()) {
        runCommittedStep('recovery warning', () =>
            notifyUser('Project loaded with recovery errors. Save a new copy before closing.', 'warning')
        );
    }

    return { degraded, durable };
}

function restartPreviousProjectPersistence(context: ReplacementContext): void {
    try {
        setAutoSaveHandle(startCrdtAutoSave());
    } catch (restartError) {
        logger.error(
            new Error(`[${context}] Previous CRDT durability lifecycle restart failed`, { cause: restartError })
        );
    }
}

function restorePreviousAudioGraph(context: ReplacementContext): void {
    let stripsRestored = false;
    try {
        stripsRestored =
            retainedProjectTransition.runWithoutOutgoingEditTracking(() => ensureTrackStrips()).status === 'ready';
    } catch (error) {
        logger.error(new Error(`[${context}] Previous audio graph restoration failed`, { cause: error }));
    }
    if (stripsRestored) {
        // The reset above released every monitor capture, so the previous
        // project's 'on' tracks must re-arm against the strips just rebuilt.
        // The law settles every start, so a refusal cannot fail this restore.
        void rearmInputMonitoring(trackStore.value?.tracks ?? []);
    }
    // The rebuild above consumed the live state the teardown carried; only the
    // plugins it could not read come back without their edits.
    settleProjectSwitchPluginTeardown('refused');
}

export async function replaceProjectData({
    afterCommit,
    context,
    data,
    decodedAudioBuffers,
    outgoingProject,
    shouldProceed,
    transaction,
}: ReplaceProjectDataInput): Promise<ProjectReplacementResult> {
    let cancelPreparedStoredCandidate: (() => void) | undefined;
    const currentProject = projectStore.value;
    // Claim the flags once before the load proceeds so an abort can hand the
    // previous session back exactly as it was (`retainedProjectTransition`
    // keeps the first transition's original flags if an overlapping replacement
    // supersedes while `loading` is already true). Every abort returning through
    // `abortProjectReplacement` has left the previous session intact: none has
    // published any of the incoming project (hydration happens only in the
    // committed batch), and the audio-graph teardown abort rebuilds the previous
    // graph via `restorePreviousAudioGraph`. Mirrors `newProject`'s
    // `retainedProjectTransition.claimLoading` / `failNewProjectActivation` pair.
    //
    // The one exception is a throw *after* the CRDT authority switch, which is
    // not an abort at all — the previous session no longer exists to restore,
    // and `restorePreviousAudioGraph` is a no-op there because the projection
    // reset has already emptied the track store. That path returns through
    // `failProjectReplacement` instead.
    //
    // Claiming and restoring are one decision and need the same predicate. Every
    // caller allocates its transaction before a long await — `loadRecentProject`
    // before the project JSON read, `pickAndImportProjectFile` before
    // `file.text()` — so this can be entered already superseded. Writing the
    // flags there and then (correctly) declining to give them back on abort
    // lands in exactly the wedged state this guard exists to prevent.
    //
    // `canActivate()` is the whole test: `isCurrent()` is false here by
    // construction, because nothing has called `activate()` yet. And a
    // transaction that cannot activate can never commit — `prepare()` returns
    // false once a newer transition claims the prepared slot, and `activate()`
    // returns false once a newer one is active — so skipping the write never
    // skips it for a load that goes on to publish.
    if (currentProject && transaction.canActivate() && (shouldProceed === undefined || shouldProceed())) {
        retainedProjectTransition.claimLoading(currentProject, { loading: true, initialized: false }, transaction);
    }

    function abortProjectReplacement(): ProjectReplacementResult {
        cancelPreparedStoredCandidate?.();
        // `loading` is not cosmetic: `markDirty` reads it to tell a load's
        // hydration writes apart from a user's edit, so an abort that leaves it
        // set kills dirty tracking for the rest of the session — the unsaved
        // indicator, the autosave (gated on `dirty`), and the save-before-import
        // guard all go with it.
        //
        // Only a transition that still owns the store may write. Once a newer
        // load has superseded this one, these entry values are stale: the newer
        // load has already written its own `loading: true`, and clearing it
        // mid-hydration would mark the project it is loading dirty.
        //
        // `canActivate()` alone, and it is the same predicate the entry write
        // uses — claiming and restoring are one decision. An `isCurrent() ||`
        // disjunct here would be dead: `isCurrent()` requires `activated` plus
        // `===` on both ordering counters, `canActivate()` only `>=` on the same
        // two, so `isCurrent()` implies `canActivate()`. `newProject.ts:31`
        // carries that dead disjunct; left alone, it is not this PR's file.
        if (transaction.canActivate()) {
            if (retainedProjectTransition.restoreAfterAbort(transaction)) {
                // `markDirty` ignored the edits this window committed into the
                // outgoing project; it is the open project again, so account for them.
                markOutgoingProjectDirtyAfterAbort();
            }
        }
        transaction.abandon();
        return { status: 'aborted' };
    }

    function failProjectReplacement(): ProjectReplacementResult {
        cancelPreparedStoredCandidate?.();
        // The authority switch already happened: `createProject` installed a
        // fresh empty root and `resetAutomergeStorageProjections` replaced every
        // root-doc store's value with its `hydrateMissing()` default. The user's
        // project is out of the stores and cannot be put back from here.
        //
        // So this is not an abort, and every step the abort path takes would
        // make things worse rather than better:
        //   - `restorePreviousAudioGraph()` is a no-op here — `ensureTrackStrips`
        //     reads `trackStore.value?.tracks`, which the projection reset just
        //     emptied. Calling it would only look like a recovery.
        //   - restarting autosave ends in `scheduleDurabilityAttempt(0)` →
        //     `compactProject()` → `saveAllToIdb`, whose contract is "replace
        //     all persisted documents". That would overwrite the user's project
        //     on disk with the empty one, within milliseconds. The load's
        //     `stopActiveAutoSave()` deliberately stays in force.
        //   - restoring `{ loading: false, initialized: true }` would present
        //     the empty project as a normally opened session and let the user
        //     keep working in it while their real one is gone.
        //
        // What is left is a dedicated failure surface. The transient flags
        // cannot carry this state: `{ initialized: false, loading: false }`
        // renders as the full editor mid-session, because `AppShell` latches
        // `launchReady` on the first open and never re-reveals the launch
        // screen (`AppShell.tsx:436-444`). That is the same "normally opened
        // session" outcome as restoring `initialized: true`, so the flags are
        // left claimed and `projectLoadFailureStore` is what the shell renders.
        //
        // Nothing compacted, so IndexedDB still holds the user's project and a
        // reload restores it — which is what the surface tells them to do.
        try {
            projectLoadFailureStore.set({
                message: 'Your previous session was closed to open this project, and the project failed to open.',
                projectName: data.meta.name,
            });
        } catch (error) {
            logger.error(new Error(`[${context}] Failed to publish the load failure`, { cause: error }));
        }
        // No `notifyUser` here. The surface above carries the same sentence and
        // does not auto-dismiss, and a toast would say it twice — the second
        // time invisibly, since the toast host is `z-50` under this overlay's
        // opaque `z-[10000]`.
        return { status: 'failed' };
    }

    if (!transaction.canActivate() || (shouldProceed !== undefined && !shouldProceed())) {
        return abortProjectReplacement();
    }

    try {
        if (
            !(await transaction.prepare()) ||
            (shouldProceed !== undefined && !shouldProceed()) ||
            !transaction.activate()
        ) {
            return abortProjectReplacement();
        }
    } catch (error) {
        logPreparationFailure(context, error);
        return abortProjectReplacement();
    }

    function canProceed(): boolean {
        return transaction.isCurrent() && (shouldProceed === undefined || shouldProceed());
    }
    const preparedAudio = await prepareReplacementAudioBuffers({
        context,
        data,
        decodedAudioBuffers,
        isCurrent: transaction.isCurrent,
        canProceed,
    });
    if (preparedAudio.status === 'aborted') {
        cancelPreparedStoredCandidate = preparedAudio.cancelStored;
        return abortProjectReplacement();
    }
    const { preparedEmbeddedBuffers } = preparedAudio;
    cancelPreparedStoredCandidate = preparedAudio.preparedStoredBuffers.cancel;

    const teardown = await teardownRuntimeForProjectSwitch(context, canProceed);
    if (teardown.status === 'aborted') {
        return abortProjectReplacement();
    }
    const { releaseRuntimeTransition } = teardown;

    let previousPersistenceStopped = false;
    let authorityReplaced = false;
    let replaced: ReplacedProject | null = null;

    /**
     * Settle the reset marker, reporting whether the loaded project is durable.
     *
     * Called on every path past the authority switch, the failing ones
     * included: an unsettled marker is what a later boot would have to
     * classify, and a finalization that cannot answer leaves the project
     * pending instead.
     */
    async function finalizeProjectReset(): Promise<boolean> {
        if (replaced === null) {
            return false;
        }
        const outcome = await replaced.finalize();
        if (outcome === 'finalized') {
            return true;
        }
        logger.error(new Error(`[${context}] Project reset did not finalize (${outcome})`));
        return false;
    }

    try {
        stopActiveAutoSave();
        previousPersistenceStopped = true;
        // The reset refuses a transport rolling at the switch itself, and this
        // stops it and asks again; see `resetCrdtProjectWithTransportStopped`.
        const reset = await resetCrdtProjectWithTransportStopped(
            data.meta.name,
            () => {
                authorityReplaced = true;
            },
            canProceed,
            outgoingProject
        );
        if (reset.status === 'refused') {
            // Every refusal is decided before the switch, so the previous
            // project is still the live one and this is an ordinary abort.
            logger.error(new Error(`[${context}] Project reset refused (${reset.reason})`));
            restorePreviousAudioGraph(context);
            restartPreviousProjectPersistence(context);
            return abortProjectReplacement();
        }
        replaced = reset;
        retainedProjectTransition.commitAuthority();
        // Point of no return: the loaded project now owns the document, so the
        // pedals latched under the old one can never be replayed back into it.
        forgetProjectLatchedPedals();
        projectActionHistoryToStore();
    } catch (error) {
        logPreparationFailure(context, error);
        if (authorityReplaced) {
            // The marker is settled on every path past the switch: the loaded
            // project never became durable, and finalization is what records
            // that where the next boot reads it.
            await finalizeProjectReset();
            return failProjectReplacement();
        }
        restorePreviousAudioGraph(context);
        if (previousPersistenceStopped) {
            restartPreviousProjectPersistence(context);
        }
        return abortProjectReplacement();
    } finally {
        releaseRuntimeTransition();
    }

    // Playback has stopped, the old graph is gone, and CRDT authority now owns
    // the incoming project. Remaining operations cannot become an abort.
    const { degraded: commitDegraded } = await commitHydratedProjectStores(context, data, preparedAudio);

    const { degraded, durable } = await settleCommittedProjectPersistence({
        context,
        afterCommit,
        preparedEmbeddedBuffers,
        initialDegraded: commitDegraded,
        isCurrent: transaction.isCurrent,
        finalizeProjectReset,
    });

    return { status: 'committed', degraded, durable };
}
