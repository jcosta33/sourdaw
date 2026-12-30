import { logger } from '#/infra/logger/appLogger';
import { withProjectAudioStorageLock } from '#/infra/storage/withProjectAudioStorageLock';
import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { ensureCachedAudioBuffersDurable } from '#/modules/AudioEngine/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    captureProjectIdentity,
    captureProjectRevision,
    exportSdawFile,
    persistCrdtProject,
} from '#/modules/CrdtDocument/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { projectOriginalMediaPort } from '../../../ports/projectOriginalMediaPort';
import { projectDirectory } from '../../../repositories/project/projectDirectory';
import { projectDirectoryBinding } from '../../../repositories/project/projectDirectoryBinding';
import { readNamedProjectJson } from '../../../repositories/project/readNamedProjectJson';
import { writeNamedProjectJsonByKey } from '../../../repositories/project/writeNamedProjectJsonByKey';
import { projectLoadFailureStore } from '../../../stores/projectLoadFailureStore';
import { projectStore, type ProjectStoreState } from '../../../stores/projectStore';
import { isNativeProjectRuntimeAvailable } from '../../isNativeProjectRuntimeAvailable';
import { addToRecentProjects } from '../../recentProjects/addToRecentProjects';
import { getRecentProjects } from '../../recentProjects/helpers';
import { type buildProjectData } from '../fileIO/buildProjectData';
import { getProjectSnapshotKey } from '../getProjectSnapshotKey';
import { staleJoinIdentityCleanup } from '../helpers/clearStaleJoinIdentity';
import { collectProjectFreezeOnlyBufferIds } from '../helpers/collectProjectFreezeOnlyBufferIds';
import { collectProjectOriginalHashes } from '../helpers/collectProjectOriginalHashes';
import { unsavedClosedTakes } from '../helpers/unsavedClosedTakes';
import { migrateActiveProjectIdentity } from '../migrateActiveProjectIdentity';

import { buildPreparedProjectSaveData } from './buildPreparedProjectSaveData';
import { captureExternalPluginStates } from './captureExternalPluginStates';
import { collectProjectDirectoryPcm } from './collectProjectDirectoryPcm';
import { pluginStateEditCount } from './pluginStateEditCount';

const {
    beginProjectDirectorySelection,
    bindProjectDirectoryRoot,
    cachedProjectDirectoryRoot,
    loadProjectDirectoryRoot,
    openProjectDirectory,
} = projectDirectoryBinding;

type AudioDurabilityReceipt = {
    isCurrent: () => boolean;
    release: () => void;
};

function readNamedSnapshotProjectId(raw: string | null): string | undefined {
    if (raw === null) {
        return undefined;
    }
    try {
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed !== 'object' || parsed === null || !('meta' in parsed)) {
            return undefined;
        }
        const meta = parsed.meta;
        if (typeof meta !== 'object' || meta === null || !('projectId' in meta)) {
            return undefined;
        }
        return typeof meta.projectId === 'string' && meta.projectId.length > 0 ? meta.projectId : undefined;
    } catch (error) {
        logger.warn('[saveProject] Existing named snapshot could not be parsed for ownership check', error);
        return undefined;
    }
}

function assertRecentKeyOwnedByProject(recentKey: string, projectId: string | undefined): void {
    const existingRecent = getRecentProjects().find((entry) => entry.key === recentKey);
    if (existingRecent?.projectId !== undefined && projectId !== undefined && existingRecent.projectId !== projectId) {
        throw new Error('[saveProject] Named snapshot key belongs to a different project');
    }
}

async function commitLockedProjectSnapshot(input: {
    scope: Parameters<Parameters<typeof withProjectAudioStorageLock>[0]>[0];
    admittedPreflightReceipt: AudioDurabilityReceipt;
    releasePreflightReceipt: () => void;
    persistedProject: ProjectStoreState;
    recentKey: string;
    folderSave: boolean;
    selectedRoot: Promise<FileSystemDirectoryHandle> | null;
    built: Awaited<ReturnType<typeof buildPreparedProjectSaveData>>['built'];
    settledTakesAtSnapshot: number;
    everyPluginCaptured: boolean;
    pluginEditsAtCapture: number;
    assertSnapshotContinuation: (audioDurabilityReceipt?: AudioDurabilityReceipt) => void;
}): Promise<boolean> {
    const {
        scope,
        admittedPreflightReceipt,
        releasePreflightReceipt,
        persistedProject,
        recentKey,
        folderSave,
        selectedRoot,
        built,
        settledTakesAtSnapshot,
        everyPluginCaptured,
        pluginEditsAtCapture,
        assertSnapshotContinuation,
    } = input;
    let audioDurabilityReceipt: AudioDurabilityReceipt | undefined;
    try {
        // A writer can publish its pending source after this Save
        // queued but before it acquired the lock. Reject that
        // receipt before awaiting any writer queued behind us.
        assertSnapshotContinuation(admittedPreflightReceipt);
        admittedPreflightReceipt.release();
        releasePreflightReceipt();
        const audioDurability = await ensureSaveAudioBuffersDurable(built.requiredAudioBufferIds, scope);
        if (audioDurability.status !== 'durable') {
            throw new Error('[saveProject] Required audio PCM could not be made durable');
        }
        audioDurabilityReceipt = audioDurability;
        assertSnapshotContinuation(audioDurabilityReceipt);

        assertRecentKeyOwnedByProject(recentKey, persistedProject.projectId);
        const existingSnapshotProjectId = readNamedSnapshotProjectId(await readNamedProjectJson(recentKey));
        assertSnapshotContinuation(audioDurabilityReceipt);
        if (existingSnapshotProjectId !== undefined && existingSnapshotProjectId !== persistedProject.projectId) {
            throw new Error('[saveProject] Named snapshot key belongs to a different project');
        }

        await persistCrdtProject();
        assertSnapshotContinuation(audioDurabilityReceipt);

        if (folderSave) {
            await commitProjectDirectory({
                projectId: persistedProject.projectId!,
                createdAt: persistedProject.createdAt,
                recentKey,
                selectedRoot,
                built,
                audioDurabilityReceipt,
                assertSnapshotContinuation,
            });
        }

        // Awaited, so a rejected transaction reaches the catch below
        // rather than being reported as a successful save.
        await writeNamedProjectJsonByKey(recentKey, JSON.stringify(built.data));
        assertSnapshotContinuation(audioDurabilityReceipt);

        // Only record the recent-projects entry once the snapshot
        // write committed for the exact revision it serialized.
        addToRecentProjects(built.data.meta.name, recentKey, built.data.meta.projectId);
        assertSnapshotContinuation(audioDurabilityReceipt);

        // The CRDT snapshot and named project file establish the same
        // durable project identity and exact PCM set. A plugin edit
        // missing from it keeps the project dirty for the next save.
        const latest = projectStore.value!;
        projectStore.set({
            ...latest,
            dirty: !everyPluginCaptured || pluginStateEditCount.read() !== pluginEditsAtCapture,
            identityPersistencePending: false,
        });
        unsavedClosedTakes.markSavedThrough(settledTakesAtSnapshot);
        return true;
    } finally {
        audioDurabilityReceipt?.release();
    }
}

/**
 * A later edit moved the project revision while this snapshot was being
 * persisted. The refusal is deliberate: the old snapshot must not certify the
 * newer changes. A background save treats that interruption as expected, while
 * an explicit Save still reports failure.
 */
class ProjectSnapshotSupersededError extends Error {
    constructor() {
        super('[saveProject] Project or audio changed during snapshot persistence: the project revision moved');
        this.name = 'ProjectSnapshotSupersededError';
    }
}

type SaveAudioDurabilityResult = Awaited<ReturnType<typeof ensureCachedAudioBuffersDurable>>;

async function ensureSaveAudioBuffersDurable(
    ids: readonly string[],
    scope?: Parameters<typeof ensureCachedAudioBuffersDurable>[1]
): Promise<SaveAudioDurabilityResult> {
    const result = await ensureCachedAudioBuffersDurable(ids, scope, { preferWorkerRead: true });
    if (result.status === 'superseded') {
        throw new ProjectSnapshotSupersededError();
    }
    return result;
}

let latestSave: Promise<boolean> | undefined;

function assertProjectSnapshotAuthority(): void {
    if (agentProjectRepairStateStore.value !== null) {
        throw new Error('[saveProject] Project repair became required before snapshot persistence');
    }
}

/** Names the one authority that moved since the snapshot, so a refusal seen only in a remote log says which. */
function describeSnapshotChange(
    persistedProject: ProjectStoreState,
    snapshotRevision: string,
    audioDurabilityReceipt: AudioDurabilityReceipt | undefined
): string | null {
    const activeProject = projectStore.value;
    if (!activeProject) {
        return 'the project closed';
    }
    if (activeProject.createdAt !== persistedProject.createdAt) {
        return 'the project creation identity changed';
    }
    if (activeProject.projectId !== persistedProject.projectId) {
        return 'the project id changed';
    }
    if (captureProjectRevision() !== snapshotRevision) {
        return 'the project revision moved';
    }
    if (audioDurabilityReceipt !== undefined && !audioDurabilityReceipt.isCurrent()) {
        return 'the required audio durability receipt is no longer current';
    }
    return null;
}

function createSnapshotContinuationAssertion(
    persistedProject: ProjectStoreState,
    snapshotRevision: string,
    isCurrent: () => boolean
) {
    return (audioDurabilityReceipt?: AudioDurabilityReceipt): void => {
        // A public project edit updates its store immediately but may defer
        // the corresponding Automerge write until the next animation frame.
        // Expose that write before every post-await authority check so the
        // original serialized revision cannot certify a newer visible state.
        flushAutomergeStorageWrites();
        if (!isCurrent()) {
            throw new Error('[saveProject] Active project changed during snapshot persistence');
        }
        assertProjectSnapshotAuthority();
        const change = describeSnapshotChange(persistedProject, snapshotRevision, audioDurabilityReceipt);
        if (change === 'the project revision moved') {
            throw new ProjectSnapshotSupersededError();
        }
        if (change !== null) {
            throw new Error(`[saveProject] Project or audio changed during snapshot persistence: ${change}`);
        }
    };
}

let pendingFolderSelection: { projectId: string; root: Promise<FileSystemDirectoryHandle> } | null = null;

function folderSaveAvailable(): boolean {
    return !isNativeProjectRuntimeAvailable() && typeof window.showDirectoryPicker === 'function';
}

/**
 * Ask for the project folder only when the user pressed Save.
 *
 * Chromium keeps user activation for seconds after any interaction, so inferring
 * intent from it let the 30 s autosave, a replacement pre-save, or a take-saving
 * reset open a folder dialog nobody asked for. The caller states the intent
 * instead. A save queued behind the one that opened the dialog awaits the same
 * pending selection, so two presses produce one dialog and one folder.
 */
function requestProjectFolderSelection(): Promise<FileSystemDirectoryHandle> | null {
    if (projectLoadFailureStore.value !== null) {
        return null;
    }
    const project = projectStore.value;
    if (!project || !folderSaveAvailable()) {
        return null;
    }
    const projectId = project.projectId;
    if (projectId && cachedProjectDirectoryRoot(projectId)) {
        return null;
    }
    if (projectId && pendingFolderSelection?.projectId === projectId) {
        return pendingFolderSelection.root;
    }
    const selection = beginProjectDirectorySelection();
    void selection.catch(() => undefined);
    if (projectId) {
        pendingFolderSelection = { projectId, root: selection };
    }
    return selection;
}

/** False when a loaded plugin's current state may be missing from the snapshot this save writes. */
async function captureEveryPluginState(shouldNotify: () => boolean): Promise<boolean> {
    try {
        const capture = await captureExternalPluginStates();
        return capture.rejectedPlugins.length === 0;
    } catch (error) {
        logger.warn('[saveProject] Native plugin state capture failed:', error);
        if (shouldNotify()) {
            notifyUser(
                'Plugin state could not be captured — the project still reports unsaved changes, so save again to retry.',
                'warning'
            );
        }
        return false;
    }
}

async function selectProjectDirectoryRoot(
    projectId: string,
    selectedRoot: Promise<FileSystemDirectoryHandle> | null
): Promise<FileSystemDirectoryHandle | null> {
    if (selectedRoot) {
        try {
            return await selectedRoot;
        } catch (error) {
            // A dismissed or unavailable picker is not a failed save: the named project save below
            // is exactly what Save wrote before project folders existed, and a folder already bound
            // to this project is still its folder of record.
            logger.warn('[saveProject] Project folder was not selected:', error);
        }
    }
    try {
        return await loadProjectDirectoryRoot(projectId);
    } catch (error) {
        logger.warn('[saveProject] Project folder bookmark could not be read:', error);
        return null;
    }
}

async function commitProjectDirectory({
    projectId,
    createdAt,
    recentKey,
    selectedRoot,
    built,
    audioDurabilityReceipt,
    assertSnapshotContinuation,
}: {
    projectId: string;
    createdAt: number;
    recentKey: string;
    selectedRoot: Promise<FileSystemDirectoryHandle> | null;
    built: NonNullable<Awaited<ReturnType<typeof buildProjectData>>>;
    audioDurabilityReceipt: AudioDurabilityReceipt;
    assertSnapshotContinuation: (receipt?: AudioDurabilityReceipt) => void;
}): Promise<void> {
    const root = await selectProjectDirectoryRoot(projectId, selectedRoot);
    if (!root) {
        // No folder was offered, chosen or bound, so the named save is the whole save.
        return;
    }
    assertSnapshotContinuation(audioDurabilityReceipt);
    const directory = await openProjectDirectory(root, projectId, true);
    assertSnapshotContinuation(audioDurabilityReceipt);
    // Let a continuation refusal propagate. The folder helpers forward a
    // throwing shouldContinue unchanged, so a revision-moved snapshot keeps its
    // superseded classification instead of becoming their plain authority error.
    const isCurrent = (): boolean => {
        assertSnapshotContinuation(audioDurabilityReceipt);
        return true;
    };
    const originals = await projectOriginalMediaPort.capture(
        projectId,
        collectProjectOriginalHashes(built.data),
        isCurrent
    );
    assertSnapshotContinuation(audioDurabilityReceipt);
    const pcm = await collectProjectDirectoryPcm(built.requiredAudioBufferIds, isCurrent);
    assertSnapshotContinuation(audioDurabilityReceipt);
    const document = new Uint8Array(await exportSdawFile().arrayBuffer());
    assertSnapshotContinuation(audioDurabilityReceipt);
    await projectDirectory.write({
        directory,
        projectId,
        document,
        snapshot: JSON.stringify(built.data),
        media: originals.media,
        unavailableOriginals: originals.unavailable,
        pcm,
        freezeProjectIdByBufferId: new Map(collectProjectFreezeOnlyBufferIds(built.data).map((id) => [id, createdAt])),
        isCurrent,
    });
    assertSnapshotContinuation(audioDurabilityReceipt);
    await bindProjectDirectoryRoot(projectId, root, recentKey);
    assertSnapshotContinuation(audioDurabilityReceipt);
}

/**
 * Saves run one at a time, and each persists its own snapshot. Every save
 * publishes a fresh `updatedAt` into the project before it builds its
 * snapshot, so a second save overlapping the first (the 30 s autosave firing
 * during a Save the user asked for) moved the first one's revision and the
 * first save refused itself.
 */
export type SaveProjectOptions = {
    /**
     * True only for a Save the user explicitly asked for. Nothing else may open
     * the folder picker: a background save or a replacement's pre-save must use
     * the folder the project already bound. It is also the only save whose
     * superseded snapshot reports a failed Save rather than an expected
     * background interruption.
     */
    requestFolderSelection?: boolean;
    /** The replacement still owns the outgoing document while it saves a take that just closed. */
    outgoingProject?: { shouldContinue: () => boolean };
};

type OutgoingSave = { identity: string; shouldContinue: () => boolean };

export function saveProject({
    requestFolderSelection = false,
    outgoingProject,
}: SaveProjectOptions = {}): Promise<boolean> {
    // The picker must start in the gesture turn, before the queued predecessor
    // settles or migration and plugin capture await.
    const selectedRoot = requestFolderSelection ? requestProjectFolderSelection() : null;
    const outgoing = outgoingProject && {
        identity: captureProjectIdentity(),
        shouldContinue: outgoingProject.shouldContinue,
    };
    const save = runSaveAfter(latestSave, selectedRoot, outgoing, requestFolderSelection);
    latestSave = save;
    // Only a save still in flight is waited on: once it settles, fulfilled or
    // rejected, the next save starts at once.
    const releaseQueueSlot = (): void => {
        if (latestSave === save) {
            latestSave = undefined;
            pendingFolderSelection = null;
        }
    };
    void save.then(releaseQueueSlot, releaseQueueSlot);
    // The caller gets its own promise, which nothing here handles, so a
    // rejection it ignores still reports as unhandled, as it did before the queue.
    return save.then((saved) => saved);
}

async function runSaveAfter(
    predecessor: Promise<boolean> | undefined,
    selectedRoot: Promise<FileSystemDirectoryHandle> | null,
    outgoing: OutgoingSave | undefined,
    explicitUserSave: boolean
): Promise<boolean> {
    if (predecessor) {
        // Only the order matters here; the predecessor's own caller receives
        // its result, rejection included, through the promise it was handed.
        try {
            await predecessor;
        } catch (error) {
            logger.warn('[saveProject] Predecessor save rejected before queued save began', error);
        }
    }
    return persistProjectSnapshot(selectedRoot, outgoing, explicitUserSave);
}

function shouldNotifyOutgoingSaveFailure(outgoing: OutgoingSave | undefined): boolean {
    return !outgoing || outgoing.shouldContinue();
}

function handlePersistProjectFailure(
    error: unknown,
    outgoing: OutgoingSave | undefined,
    explicitUserSave: boolean
): false {
    if (error instanceof ProjectSnapshotSupersededError && !explicitUserSave) {
        logger.warn(
            '[saveProject] Background snapshot was superseded by newer edits; the project stays dirty for the next save.',
            error
        );
        return false;
    }
    logger.warn('[saveProject] Project persistence failed:', error);
    if (shouldNotifyOutgoingSaveFailure(outgoing)) {
        notifyUser('Save failed — your latest changes could not be persisted.', 'error');
    }
    return false;
}

function captureSaveOwnership(outgoing: OutgoingSave | undefined): () => boolean {
    const identity = captureProjectIdentity();
    return () => {
        if (captureProjectIdentity() !== identity) {
            return false;
        }
        if (outgoing) {
            return outgoing.identity === identity && outgoing.shouldContinue();
        }
        return projectStore.value?.loading === false;
    };
}

async function settlePendingJoinIdentityCleanupForSave(
    recentKey: string,
    projectId: string | undefined,
    isCurrent: () => boolean
): Promise<boolean> {
    const staleIdentityCleared = await staleJoinIdentityCleanup.retry({ key: recentKey, projectId });
    if (!staleIdentityCleared) {
        throw new Error('[saveProject] The saved version from before joining could not be cleared');
    }
    return isCurrent();
}

type IdentityMigrationOutcome = { status: 'fulfilled' } | { status: 'rejected'; error: unknown };

/** Logs a migration rejection without delaying the save's cleanup refusal. */
function observeAbandonedIdentityMigration(
    identityMigrationOutcome: Promise<IdentityMigrationOutcome>,
    warningMessage: string
): void {
    void identityMigrationOutcome.then((migrationOutcome) => {
        if (migrationOutcome.status === 'rejected') {
            logger.warn(warningMessage, migrationOutcome.error);
        }
        return undefined;
    });
}

async function prepareProjectSnapshotAuthority(
    recentKey: string,
    project: ProjectStoreState,
    isCurrent: () => boolean
): Promise<boolean> {
    // Enter the identity migration in the save's own synchronous turn:
    // the join cleanup read below yields, and the snapshot must wait for
    // the migration the save started. Settle its outcome now so a
    // rejection is observed on every path below.
    const identityMigrationOutcome = migrateActiveProjectIdentity().then(
        () => ({ status: 'fulfilled' as const }),
        (error: unknown) => ({ status: 'rejected' as const, error })
    );

    let joinCleanupAccepted: boolean;
    try {
        joinCleanupAccepted = await settlePendingJoinIdentityCleanupForSave(
            recentKey,
            project.projectId,
            isCurrent
        );
    } catch (cleanupError) {
        observeAbandonedIdentityMigration(
            identityMigrationOutcome,
            '[saveProject] Identity migration failed after join identity cleanup threw:'
        );
        throw cleanupError;
    }
    if (!joinCleanupAccepted) {
        observeAbandonedIdentityMigration(
            identityMigrationOutcome,
            '[saveProject] Identity migration failed after join identity cleanup refused the save:'
        );
        return false;
    }
    try {
        assertRecentKeyOwnedByProject(recentKey, project.projectId);
    } catch (ownershipError) {
        observeAbandonedIdentityMigration(
            identityMigrationOutcome,
            '[saveProject] Identity migration failed after the named snapshot key ownership check refused the save:'
        );
        throw ownershipError;
    }

    const migrationOutcome = await identityMigrationOutcome;
    if (migrationOutcome.status === 'rejected') {
        throw migrationOutcome.error;
    }
    return isCurrent();
}

function assertSavedProjectCurrent(
    project: ProjectStoreState,
    isCurrent: () => boolean
): { project: ProjectStoreState; projectId: string } {
    const current = projectStore.value;
    if (!isCurrent() || !current?.projectId || current.createdAt !== project.createdAt) {
        throw new Error('[saveProject] Active project changed before persistence');
    }
    return { project: current, projectId: current.projectId };
}

async function persistProjectSnapshot(
    selectedRoot: Promise<FileSystemDirectoryHandle> | null,
    outgoing: OutgoingSave | undefined,
    explicitUserSave: boolean
): Promise<boolean> {
    // Everything below assumes `projectStore` identifies the project the other
    // stores hold. That pairing only survives while a project is open. After a
    // load replaced the CRDT authority and then failed, `projectStore` still
    // carries the *previous* project's `name` and `createdAt` — the metadata
    // write lives in the batch that never ran — while every other store holds
    // its projection default. So `recentKey` resolves to the user's real
    // project and `buildProjectData()` serialises the emptied stores into it.
    //
    // Guarded here rather than at the call sites because there are eight of
    // them, and one needs no user at all: `dirty` is still true and
    // `stopPlayback()` already ran, so `useAppInitialization`'s 30 s autosave
    // interval fires on its own within half a minute of the failure, and
    // `handleSaveProject` can be driven through `executeAppAction` by an AI
    // response that resolves after it.
    //
    // NOTE for callers: unlike the `false` returned from the catch below, this
    // one is NOT accompanied by a notification. The failure surface is already
    // on screen saying so, and the shell around it is `inert`, which takes the
    // toast host out of the accessibility tree. Do not read a `false` from this
    // function as "the user has been told" — several comments below say
    // "already notified", and that only holds for the catch.
    if (projectLoadFailureStore.value !== null) {
        return false;
    }

    const project = projectStore.value;
    if (!project) {
        return true;
    }

    // Key recent projects by a stable per-project id (createdAt, set once at
    // creation and preserved across renames and reloads) rather than the
    // mutable display name — so duplicate names don't collide and a rename
    // doesn't orphan the old key.
    const recentKey = getProjectSnapshotKey(project.createdAt);
    const folderSave = folderSaveAvailable();

    const isCurrent = captureSaveOwnership(outgoing);
    if (!isCurrent()) {
        return false;
    }

    try {
        if (!(await prepareProjectSnapshotAuthority(recentKey, project, isCurrent))) {
            return false;
        }

        // Capture each loaded native plugin's live state chunk into project truth
        // before serialization, so a reopened project restores editor-driven state
        // (presets, oversampling, internal routing) instead of plugin defaults.
        // A capture failure must not abort the save — the rest of the
        // project still persists. A plugin whose state could not be read, a
        // rejected capture, or a failed capture leaves a live edit out of project
        // truth, so this save must not read as a clean success for it. Neither
        // may a plugin edit reported after its state was read.
        const pluginEditsAtCapture = pluginStateEditCount.read();
        const everyPluginCaptured = await captureEveryPluginState(() => shouldNotifyOutgoingSaveFailure(outgoing));

        const { project: current, projectId: currentProjectId } = assertSavedProjectCurrent(project, isCurrent);
        const persistedProject = current;
        assertRecentKeyOwnedByProject(recentKey, persistedProject.projectId);

        // Write a flat-JSON ProjectData snapshot under the SAME key the
        // recent entry uses, so loadRecentProject can reopen it. The
        // snapshot is the persisted per-project save; the CRDT doc (above)
        // is the live active document. One shared buildProjectData()
        // serializer backs both this snapshot and the .sourdaw export, so
        // they can't drift from the shape
        // hydrateModuleStoresFromProjectData expects.
        //
        // The snapshot references audio by buffer id and embeds no PCM.
        // The audio of record is the runtime cache's
        // own IndexedDB store, which already holds the same samples as raw
        // Float32Array; base64 in this snapshot was a second copy of it,
        // paid for at ~430 ms of main thread per minute of stereo and 1.333x
        // in bytes. loadRecentProject resolves the ids through the cache,
        // exactly as the boot restore path already does.
        //
        const { built, settledTakesAtSnapshot } = await buildPreparedProjectSaveData({
            projectId: currentProjectId,
            createdAt: current.createdAt,
            isCurrent,
        });

        const assertSnapshotContinuation = createSnapshotContinuationAssertion(
            persistedProject,
            built.snapshotRevision,
            isCurrent
        );

        let preflightReceipt: AudioDurabilityReceipt | undefined;
        try {
            assertSnapshotContinuation();
            const preflight = await ensureSaveAudioBuffersDurable(built.requiredAudioBufferIds);
            if (preflight.status !== 'durable') {
                throw new Error('[saveProject] Required audio PCM could not be made durable');
            }
            preflightReceipt = preflight;
            assertSnapshotContinuation(preflightReceipt);

            const admittedPreflightReceipt = preflightReceipt;
            return await withProjectAudioStorageLock((scope) =>
                commitLockedProjectSnapshot({
                    scope,
                    admittedPreflightReceipt,
                    releasePreflightReceipt: () => {
                        preflightReceipt = undefined;
                    },
                    persistedProject,
                    recentKey,
                    folderSave,
                    selectedRoot,
                    built,
                    settledTakesAtSnapshot,
                    everyPluginCaptured,
                    pluginEditsAtCapture,
                    assertSnapshotContinuation,
                })
            );
        } finally {
            preflightReceipt?.release();
        }
    } catch (error) {
        return handlePersistProjectFailure(error, outgoing, explicitUserSave);
    }
}
