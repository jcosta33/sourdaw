import { awaitTransaction } from '#/infra/storage/awaitIndexedDb';
import {
    runInProjectAudioStorageLock,
    type ProjectAudioStorageLockScope,
    withProjectAudioStorageLock,
} from '#/infra/storage/withProjectAudioStorageLock';

import {
    AUDIO_BUFFER_METADATA_STORE as META_STORE_NAME,
    AUDIO_BUFFER_PCM_STORE as STORE_NAME,
} from '../models/AudioBufferStorageSchema';
import { readDurableAudioBufferRevision } from '../transformers/audioBufferPersistenceIdentity';

import { openAudioBufferCacheDatabase } from './audioBufferCacheConnection';
import {
    ensureResidentDurabilitySource,
    getCachedAudioDurabilitySource,
    publishDurableDurabilitySource,
    type CachedAudioDurabilitySource,
} from './audioBufferCacheDurability';
import { startCachedAudioDurabilityAttempt } from './audioBufferCacheDurabilityAttempts';
import { preparedAudioBufferLifecycle } from './audioBufferCacheLifecycle';
import { hasResidentAudioBuffer, readResidentFreezeProjectId } from './audioBufferCacheResidency';
import { readOrdinaryPcmAndMetadata } from './audioBufferCacheRows';
import {
    captureAudioStorageWriteAdmission,
    isAudioStorageWriteAdmissionCurrent,
    type AudioStorageWriteAdmissionWitness,
} from './audioBufferCacheStorageWrite';

type CachedAudioBuffersDurabilityResult =
    | {
          status: 'durable';
          isCurrent: () => boolean;
          release: () => void;
      }
    | {
          status: 'failed';
          failedIds: readonly string[];
      }
    | {
          status: 'superseded';
      };

type CheckpointRetentionDurabilityReceipt = {
    status: 'durable';
    isCurrent: () => boolean;
    release: () => void;
};

type CheckpointRetentionDurabilityAuthority = {
    bufferIds: readonly string[];
    expectedPersistenceRevisionById: ReadonlyMap<string, string>;
    isCurrent: () => boolean;
};

const checkpointRetentionAuthorityByReceipt = new WeakMap<
    CheckpointRetentionDurabilityReceipt,
    CheckpointRetentionDurabilityAuthority
>();

type ProjectDurabilityWitness = ReturnType<typeof preparedAudioBufferLifecycle.captureProjectDurabilityWitness>;

type ProjectDurabilityReservations = ReturnType<typeof preparedAudioBufferLifecycle.beginProjectDurabilityReservations>;

type DurableAttemptCapture = {
    id: string;
    attempt: Promise<boolean>;
};

type DurableProjectState = {
    requiredIds: readonly string[];
    admissionWitness: AudioStorageWriteAdmissionWitness;
    lifecycleWitness: ProjectDurabilityWitness;
    capturedSourceById: Map<string, CachedAudioDurabilitySource | undefined>;
    runtimeAbsentAtCaptureById: Map<string, boolean>;
    capturedAttempts: readonly DurableAttemptCapture[];
    reservations: ProjectDurabilityReservations;
    isCurrent: () => boolean;
    releaseSuperseded: () => CachedAudioBuffersDurabilityResult;
    failAndRelease: (failedIds: readonly string[]) => CachedAudioBuffersDurabilityResult;
};

export function authenticateCheckpointAudioRetentionReceipt(
    durabilityReceipt: CheckpointRetentionDurabilityReceipt
): CheckpointRetentionDurabilityAuthority {
    const authority = checkpointRetentionAuthorityByReceipt.get(durabilityReceipt);
    if (!authority) {
        throw new Error('Checkpoint audio retention requires an authentic active durability receipt.');
    }
    return authority;
}

type ReadAudioDurabilityInWorker = (ids: readonly string[]) => Promise<readonly (string | null)[] | undefined>;

export async function readDurableAudioBufferRevisions(
    ids: readonly string[],
    readInWorker?: ReadAudioDurabilityInWorker
): Promise<ReadonlyMap<string, string | null>> {
    if (ids.length === 0) {
        return new Map();
    }
    const database = await openAudioBufferCacheDatabase();
    if (readInWorker) {
        const revisions = await readInWorker(ids);
        if (revisions !== undefined) {
            return new Map(ids.map((id, index) => [id, revisions[index] ?? null] as const));
        }
    }
    const transaction = database.transaction([STORE_NAME, META_STORE_NAME], 'readonly');
    const pairs = await Promise.all(ids.map((id) => readOrdinaryPcmAndMetadata(transaction, id)));
    await awaitTransaction(transaction);
    return new Map(
        ids.map((id, index) => [id, readDurableAudioBufferRevision(pairs[index]?.[0], pairs[index]?.[1])] as const)
    );
}

function supersededDurabilityResult(): CachedAudioBuffersDurabilityResult {
    return { status: 'superseded' };
}

function captureDurableSourceSnapshot(requiredIds: readonly string[]): {
    capturedSourceById: Map<string, CachedAudioDurabilitySource | undefined>;
    runtimeAbsentAtCaptureById: Map<string, boolean>;
} {
    const capturedSourceById = new Map<string, CachedAudioDurabilitySource | undefined>();
    const runtimeAbsentAtCaptureById = new Map<string, boolean>();
    for (const id of requiredIds) {
        const runtimeAbsent = !hasResidentAudioBuffer(id);
        runtimeAbsentAtCaptureById.set(id, runtimeAbsent);
        let source = getCachedAudioDurabilitySource(id);
        if (source === undefined && !runtimeAbsent) {
            source = ensureResidentDurabilitySource(id, readResidentFreezeProjectId(id));
        }
        capturedSourceById.set(id, source);
    }
    return { capturedSourceById, runtimeAbsentAtCaptureById };
}

function captureDurableAttempts(
    requiredIds: readonly string[],
    scope: ProjectAudioStorageLockScope
): DurableAttemptCapture[] {
    const attempts: DurableAttemptCapture[] = [];
    for (const id of requiredIds) {
        const source = getCachedAudioDurabilitySource(id);
        if (!source) {
            continue;
        }
        if (source.status === 'removed') {
            attempts.push({ id, attempt: Promise.resolve(false) });
            continue;
        }
        if (source.status === 'pending') {
            attempts.push({ id, attempt: source.attempt ?? Promise.resolve(false) });
            continue;
        }
        if (
            (source.status === 'failed' || source.status === 'unpersisted') &&
            (source.data || source.dataFactory || source.folderPcm)
        ) {
            attempts.push({ id, attempt: startCachedAudioDurabilityAttempt(id, source, scope) });
        }
    }
    return attempts;
}

function areCapturedDurabilitySourcesCurrent(
    requiredIds: readonly string[],
    capturedSourceById: ReadonlyMap<string, CachedAudioDurabilitySource | undefined>
): boolean {
    for (const id of requiredIds) {
        if (getCachedAudioDurabilitySource(id) !== capturedSourceById.get(id)) {
            return false;
        }
    }
    return true;
}

function createDurableProjectState(
    requiredIds: readonly string[],
    admissionWitness: AudioStorageWriteAdmissionWitness,
    lifecycleWitness: ProjectDurabilityWitness,
    scope: ProjectAudioStorageLockScope
): DurableProjectState {
    const { capturedSourceById, runtimeAbsentAtCaptureById } = captureDurableSourceSnapshot(requiredIds);
    const capturedAttempts = captureDurableAttempts(requiredIds, scope);
    const reservations = preparedAudioBufferLifecycle.beginProjectDurabilityReservations(lifecycleWitness);

    function isCurrent(): boolean {
        return (
            isAudioStorageWriteAdmissionCurrent(admissionWitness) &&
            reservations.isCurrent() &&
            preparedAudioBufferLifecycle.isProjectDurabilityWitnessCurrent(lifecycleWitness) &&
            areCapturedDurabilitySourcesCurrent(requiredIds, capturedSourceById)
        );
    }

    function releaseSuperseded(): CachedAudioBuffersDurabilityResult {
        reservations.release();
        return supersededDurabilityResult();
    }

    function failAndRelease(failedIds: readonly string[]): CachedAudioBuffersDurabilityResult {
        const wasCurrent = isCurrent();
        reservations.release();
        if (wasCurrent) {
            return { status: 'failed', failedIds };
        }
        return supersededDurabilityResult();
    }

    return {
        requiredIds,
        admissionWitness,
        lifecycleWitness,
        capturedSourceById,
        runtimeAbsentAtCaptureById,
        capturedAttempts,
        reservations,
        isCurrent,
        releaseSuperseded,
        failAndRelease,
    };
}

async function runDurableAttempts(state: DurableProjectState): Promise<CachedAudioBuffersDurabilityResult | null> {
    const attemptResults = await Promise.all(
        state.capturedAttempts.map(async ({ id, attempt }) => ({
            id,
            persisted: await attempt,
        }))
    );
    if (!state.isCurrent()) {
        return state.releaseSuperseded();
    }
    const failedAttemptIds: string[] = [];
    for (const { id, persisted } of attemptResults) {
        if (!persisted) {
            failedAttemptIds.push(id);
        }
    }
    if (failedAttemptIds.length > 0) {
        return state.failAndRelease(failedAttemptIds);
    }
    return null;
}

async function recoverDurableProjectReservations(
    state: DurableProjectState
): Promise<CachedAudioBuffersDurabilityResult | null> {
    const recoveryRevisions = await preparedAudioBufferLifecycle.captureProjectRecoveryRevisions(
        state.lifecycleWitness
    );
    if (recoveryRevisions === null || !state.isCurrent()) {
        return state.releaseSuperseded();
    }
    if (!state.reservations.strengthen() || !state.isCurrent()) {
        return state.releaseSuperseded();
    }
    const recovery = await preparedAudioBufferLifecycle.recoverCapturedProjectReservations(
        recoveryRevisions,
        state.lifecycleWitness,
        state.reservations
    );
    if (recovery === 'superseded' || !state.isCurrent()) {
        return state.releaseSuperseded();
    }
    if (recovery === 'failed') {
        return state.failAndRelease(state.requiredIds);
    }
    return null;
}

function verifyDurableSourceIdentities(
    state: DurableProjectState,
    durableRevisionById: ReadonlyMap<string, string | null>
): CachedAudioBuffersDurabilityResult | null {
    for (const id of state.requiredIds) {
        const revision = durableRevisionById.get(id);
        const source = state.capturedSourceById.get(id);
        if (source !== undefined) {
            if (source.identity.status !== 'authenticated') {
                return state.failAndRelease([id]);
            }
            if (source.identity.revision !== revision) {
                return state.releaseSuperseded();
            }
            continue;
        }
        if (
            state.runtimeAbsentAtCaptureById.get(id) !== true ||
            hasResidentAudioBuffer(id) ||
            getCachedAudioDurabilitySource(id) !== undefined
        ) {
            return state.releaseSuperseded();
        }
    }
    return null;
}

function publishMissingDurableSources(
    state: DurableProjectState,
    durableRevisionById: ReadonlyMap<string, string | null>
): CachedAudioBuffersDurabilityResult | null {
    for (const id of state.requiredIds) {
        if (state.capturedSourceById.get(id) !== undefined) {
            continue;
        }
        const revision = durableRevisionById.get(id);
        if (typeof revision !== 'string') {
            return state.failAndRelease([id]);
        }
        const source = publishDurableDurabilitySource(id, revision);
        state.capturedSourceById.set(id, source);
    }
    return null;
}

function buildExpectedDurableRevisions(
    state: DurableProjectState,
    durableRevisionById: ReadonlyMap<string, string | null>
): ReadonlyMap<string, string> | CachedAudioBuffersDurabilityResult {
    const expectedPersistenceRevisionById = new Map<string, string>();
    for (const id of state.requiredIds) {
        const revision = durableRevisionById.get(id);
        if (typeof revision !== 'string') {
            return state.failAndRelease([id]);
        }
        expectedPersistenceRevisionById.set(id, revision);
    }
    return expectedPersistenceRevisionById;
}

async function readVerifiedDurableRevisions(
    state: DurableProjectState,
    readInWorker: ReadAudioDurabilityInWorker | undefined
): Promise<ReadonlyMap<string, string> | CachedAudioBuffersDurabilityResult> {
    const durableRevisionById = await readDurableAudioBufferRevisions(state.requiredIds, readInWorker);
    if (!state.isCurrent()) {
        return state.releaseSuperseded();
    }
    const failedIds: string[] = [];
    for (const id of state.requiredIds) {
        if (durableRevisionById.get(id) === null) {
            failedIds.push(id);
        }
    }
    if (failedIds.length > 0) {
        return state.failAndRelease(failedIds);
    }
    const verified = verifyDurableSourceIdentities(state, durableRevisionById);
    if (verified) {
        return verified;
    }
    const published = publishMissingDurableSources(state, durableRevisionById);
    if (published) {
        return published;
    }
    return buildExpectedDurableRevisions(state, durableRevisionById);
}

function areExpectedDurableSourcesCurrent(
    requiredIds: readonly string[],
    capturedSourceById: ReadonlyMap<string, CachedAudioDurabilitySource | undefined>,
    expectedPersistenceRevisionById: ReadonlyMap<string, string>
): boolean {
    for (const id of requiredIds) {
        const source = capturedSourceById.get(id);
        if (
            source?.identity.status !== 'authenticated' ||
            source.identity.revision !== expectedPersistenceRevisionById.get(id)
        ) {
            return false;
        }
    }
    return true;
}

function createCheckpointRetentionReceipt(
    state: DurableProjectState,
    expectedPersistenceRevisionById: ReadonlyMap<string, string>
): CheckpointRetentionDurabilityReceipt {
    let released = false;
    const authority: CheckpointRetentionDurabilityAuthority = {
        bufferIds: state.requiredIds.toSorted(),
        expectedPersistenceRevisionById,
        isCurrent: () =>
            !released &&
            state.isCurrent() &&
            areExpectedDurableSourcesCurrent(
                state.requiredIds,
                state.capturedSourceById,
                expectedPersistenceRevisionById
            ),
    };
    const receipt: CheckpointRetentionDurabilityReceipt = {
        status: 'durable',
        isCurrent: authority.isCurrent,
        release: () => {
            if (released) {
                return;
            }
            released = true;
            checkpointRetentionAuthorityByReceipt.delete(receipt);
            state.reservations.release();
        },
    };
    checkpointRetentionAuthorityByReceipt.set(receipt, authority);
    return receipt;
}

export async function ensureDurableAudioBuffersInScope(
    requiredIds: readonly string[],
    admissionWitness: AudioStorageWriteAdmissionWitness,
    scope: ProjectAudioStorageLockScope,
    {
        readInWorker,
        lifecycleWitness = preparedAudioBufferLifecycle.captureProjectDurabilityWitness(requiredIds),
        settlementsSettled = false,
    }: {
        readInWorker?: ReadAudioDurabilityInWorker;
        lifecycleWitness?: ProjectDurabilityWitness;
        settlementsSettled?: boolean;
    }
): Promise<CachedAudioBuffersDurabilityResult> {
    if (
        !settlementsSettled &&
        (admissionWitness.preparedTicketSettlements.length > 0 ||
            preparedAudioBufferLifecycle.hasPendingProjectDurabilitySettlements(lifecycleWitness))
    ) {
        return supersededDurabilityResult();
    }
    const state = createDurableProjectState(requiredIds, admissionWitness, lifecycleWitness, scope);
    try {
        const attemptResult = await runDurableAttempts(state);
        if (attemptResult) {
            return attemptResult;
        }
        const recoveryResult = await recoverDurableProjectReservations(state);
        if (recoveryResult) {
            return recoveryResult;
        }
        const durableRevisionById = await readVerifiedDurableRevisions(state, readInWorker);
        if ('status' in durableRevisionById) {
            return durableRevisionById;
        }
        return createCheckpointRetentionReceipt(state, durableRevisionById);
    } catch (error) {
        void error;
        return state.failAndRelease(requiredIds);
    }
}

function acquireDurableProjectScope(
    requiredIds: readonly string[],
    admissionWitness: AudioStorageWriteAdmissionWitness,
    lifecycleWitness: ProjectDurabilityWitness,
    readInWorker: ReadAudioDurabilityInWorker | undefined
): Promise<CachedAudioBuffersDurabilityResult> {
    return withProjectAudioStorageLock((activeScope) => {
        if (
            !isAudioStorageWriteAdmissionCurrent(admissionWitness, true) ||
            !preparedAudioBufferLifecycle.isProjectDurabilityWitnessCurrent(lifecycleWitness)
        ) {
            return Promise.resolve(supersededDurabilityResult());
        }
        return runInProjectAudioStorageLock(activeScope, () =>
            ensureDurableAudioBuffersInScope(requiredIds, admissionWitness, activeScope, {
                readInWorker,
                lifecycleWitness,
                settlementsSettled: true,
            })
        );
    });
}

export function ensureDurableAudioBuffers(
    ids: readonly string[],
    scope?: ProjectAudioStorageLockScope,
    readInWorker?: ReadAudioDurabilityInWorker
): Promise<CachedAudioBuffersDurabilityResult> {
    const requiredIds = Array.from(new Set(ids));
    const admissionWitness = captureAudioStorageWriteAdmission(requiredIds);
    if (scope !== undefined) {
        return runInProjectAudioStorageLock(scope, () =>
            ensureDurableAudioBuffersInScope(requiredIds, admissionWitness, scope, { readInWorker })
        );
    }
    const lifecycleWitness = preparedAudioBufferLifecycle.captureProjectDurabilityWitness(requiredIds);
    if (
        admissionWitness.preparedTicketSettlements.length === 0 &&
        !preparedAudioBufferLifecycle.hasPendingProjectDurabilitySettlements(lifecycleWitness)
    ) {
        return acquireDurableProjectScope(requiredIds, admissionWitness, lifecycleWitness, readInWorker);
    }
    return Promise.all([
        preparedAudioBufferLifecycle.waitForProjectDurabilityWitness(lifecycleWitness),
        ...admissionWitness.preparedTicketSettlements,
    ]).then(([settlementsCurrent]) => {
        if (!settlementsCurrent) {
            return supersededDurabilityResult();
        }
        return acquireDurableProjectScope(requiredIds, admissionWitness, lifecycleWitness, readInWorker);
    });
}
