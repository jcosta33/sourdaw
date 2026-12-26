import { type getVersionedCommandBatchIdempotentReplay } from '#/modules/Command/useCases';

import {
    AGENT_RUN_PREPARED_STEM_IMPORT_RECOVERY_SCHEMA_VERSION,
    type AgentRunPreparedStemImportRecovery,
} from '../../models/AgentRun';
import { type StemImportPromptScope } from '../../models/StemImportCapability';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { agentRunCancellation } from '../cancelAgentRun';
import { getVerifiedBatchReplayDisposition } from '../getVerifiedBatchReplayDisposition';

import { preparedStemImportCleanup } from './discardPreparedStemImportResources';

const CLEANUP_OWNER = 'stem-import-preparation';
type PreparedStemImportResource = Pick<
    StemImportPromptScope['actionSeed']['stems'][number],
    'assetLeaseId' | 'audioBufferId'
>;
type PreparedStemImportRecoveryBinding = {
    batchId: string;
    commandBatch: Parameters<typeof getVersionedCommandBatchIdempotentReplay>[0];
};
type PreparedStemImportRegistration = {
    unregister: () => void;
    physicalCleanupCompleted: boolean;
    protected: boolean;
    stem: PreparedStemImportResource;
    recovery: PreparedStemImportRecoveryBinding | null;
};
const registrations = new Map<string, PreparedStemImportRegistration>();
type PreparedStemImportRecoveryResult = { status: 'discarded' | 'missing' | 'retained' | 'transferred' };
type PreparedStemImportDiscardAuthority = 'generic-release' | 'verified-noncommit';
const reconciliations = new Map<string, Promise<PreparedStemImportRecoveryResult>>();

function key(runId: string, assetId: string): string {
    return `${runId}\u0000${assetId}`;
}

function createRegistration(input: {
    runId: string;
    stem: PreparedStemImportResource;
    protected: boolean;
    recovery: PreparedStemImportRecoveryBinding | null;
}): PreparedStemImportRegistration {
    const registrationKey = key(input.runId, input.stem.audioBufferId);
    const registration: PreparedStemImportRegistration = {
        unregister: () => undefined,
        physicalCleanupCompleted: false,
        protected: input.protected,
        stem: input.stem,
        recovery: input.recovery,
    };
    if (agentRunLifecycle.get(input.runId)) {
        registration.unregister = agentRunCancellation.registerTemporaryAssetCleanup({
            runId: input.runId,
            assetId: input.stem.audioBufferId,
            cleanupOwner: CLEANUP_OWNER,
            cleanup: () => {
                if (registrations.get(registrationKey)?.protected) {
                    throw new Error('Prepared stem cleanup is deferred until command commit truth is reconciled.');
                }
                return preparedStemImportCleanup.discard([input.stem]);
            },
        });
    }
    return registration;
}

function registerPreparedStemImportResources(input: {
    runId: string;
    stems: readonly PreparedStemImportResource[];
}): void {
    for (const stem of input.stems) {
        const registrationKey = key(input.runId, stem.audioBufferId);
        agentRunLifecycle.registerTemporaryAsset({
            runId: input.runId,
            assetId: stem.audioBufferId,
            kind: 'import',
            cleanupOwner: CLEANUP_OWNER,
        });
        registrations.set(
            registrationKey,
            createRegistration({ runId: input.runId, stem, protected: false, recovery: null })
        );
    }
}

function hydratePreparedStemImportResources(input: {
    runId: string;
    recovery: AgentRunPreparedStemImportRecovery;
    commandBatch: Parameters<typeof getVersionedCommandBatchIdempotentReplay>[0];
}): boolean {
    const persistedRecovery = agentRunLifecycle.getPreparedStemImportRecovery({
        runId: input.runId,
        batchId: input.recovery.batchId,
    });
    if (
        !persistedRecovery ||
        persistedRecovery.serializedCommandBatch !== input.recovery.serializedCommandBatch ||
        persistedRecovery.resources.length !== input.recovery.resources.length ||
        persistedRecovery.resources.some((resource, index) => {
            const candidate = input.recovery.resources[index];
            return (
                candidate === undefined ||
                candidate.audioBufferId !== resource.audioBufferId ||
                candidate.assetLeaseId !== resource.assetLeaseId
            );
        })
    ) {
        return false;
    }
    const recovery = { batchId: input.recovery.batchId, commandBatch: input.commandBatch };
    for (const resource of input.recovery.resources) {
        let stem: PreparedStemImportResource;
        if (resource.assetLeaseId === null) {
            stem = { audioBufferId: resource.audioBufferId };
        } else {
            stem = { audioBufferId: resource.audioBufferId, assetLeaseId: resource.assetLeaseId };
        }
        const registrationKey = key(input.runId, resource.audioBufferId);
        const existing = registrations.get(registrationKey);
        if (existing) {
            existing.protected = true;
            existing.recovery = recovery;
            continue;
        }
        registrations.set(registrationKey, createRegistration({ runId: input.runId, stem, protected: true, recovery }));
    }
    return true;
}

function persistPreparedStemImportRecovery(input: {
    runId: string;
    stems: readonly PreparedStemImportResource[];
    recovery: PreparedStemImportRecoveryBinding;
}): void {
    agentRunLifecycle.recordPreparedStemImportRecovery({
        runId: input.runId,
        recovery: {
            schemaVersion: AGENT_RUN_PREPARED_STEM_IMPORT_RECOVERY_SCHEMA_VERSION,
            batchId: input.recovery.batchId,
            serializedCommandBatch: input.recovery.commandBatch.serialized,
            resources: input.stems.map((stem) => ({
                audioBufferId: stem.audioBufferId,
                assetLeaseId: stem.assetLeaseId ?? null,
            })),
        },
    });
}

function forgetSettledRecoveries(runId: string, batchIds: ReadonlySet<string>): void {
    for (const batchId of batchIds) {
        if (
            [...registrations.entries()].some(
                ([registrationKey, registration]) =>
                    registrationKey.startsWith(`${runId}\u0000`) && registration.recovery?.batchId === batchId
            )
        ) {
            continue;
        }
        if (agentRunLifecycle.getPreparedStemImportRecovery({ runId, batchId })) {
            agentRunLifecycle.forgetPreparedStemImportRecovery({ runId, batchId });
        }
    }
}

function protectPreparedStemImportResources(input: {
    runId: string;
    stems: readonly PreparedStemImportResource[];
    recovery?: PreparedStemImportRecoveryBinding;
}): void {
    if (input.recovery && input.stems.length > 0) {
        persistPreparedStemImportRecovery({ ...input, recovery: input.recovery });
    }
    for (const stem of input.stems) {
        const registration = registrations.get(key(input.runId, stem.audioBufferId));
        if (registration) {
            registration.protected = true;
            if (input.recovery) {
                registration.recovery = input.recovery;
            }
        }
    }
}

function retainPreparedStemImportResourcesForRecovery(input: {
    runId: string;
    stems: readonly PreparedStemImportResource[];
    recovery?: PreparedStemImportRecoveryBinding;
}): void {
    protectPreparedStemImportResources(input);
    for (const stem of input.stems) {
        const asset = agentRunLifecycle
            .get(input.runId)
            ?.temporaryAssets.find((candidate) => candidate.assetId === stem.audioBufferId);
        if (!asset || asset.status === 'released') {
            continue;
        }
        agentRunLifecycle.prepareTemporaryAssetCleanup({
            runId: input.runId,
            assetId: stem.audioBufferId,
            cleanupOwner: CLEANUP_OWNER,
        });
    }
}

async function reconcilePreparedStemImportResourcesOnce(input: {
    runId: string;
    batchId: string;
    getVerifiedReceipt: (
        commandBatch: Parameters<typeof getVersionedCommandBatchIdempotentReplay>[0]
    ) => ReturnType<typeof getVersionedCommandBatchIdempotentReplay>;
}): Promise<PreparedStemImportRecoveryResult> {
    const registrationsForBatch = Array.from(registrations.entries()).filter(
        ([registrationKey, registration]) =>
            registrationKey.startsWith(`${input.runId}\u0000`) && registration.recovery?.batchId === input.batchId
    );
    const recovery = registrationsForBatch[0]?.[1].recovery;
    if (!recovery) {
        return { status: 'missing' };
    }
    const stems = registrationsForBatch.map(([, registration]) => registration.stem);
    const receipt = await input.getVerifiedReceipt(recovery.commandBatch);
    if (!receipt || receipt.runId !== input.runId || receipt.batchId !== input.batchId) {
        retainPreparedStemImportResourcesForRecovery({ runId: input.runId, stems });
        return { status: 'retained' };
    }
    const disposition = getVerifiedBatchReplayDisposition(receipt);
    if (disposition.status === 'committed' || disposition.status === 'executed') {
        releasePreparedStemImportResources({ runId: input.runId, stems });
        return { status: 'transferred' };
    }
    if (disposition.status === 'ambiguous') {
        retainPreparedStemImportResourcesForRecovery({ runId: input.runId, stems });
        return { status: 'retained' };
    }
    await discardPreparedStemImportResourcesAfterVerifiedNoncommit({ runId: input.runId, stems });
    return { status: 'discarded' };
}

function reconcilePreparedStemImportResources(input: {
    runId: string;
    batchId: string;
    getVerifiedReceipt: (
        commandBatch: Parameters<typeof getVersionedCommandBatchIdempotentReplay>[0]
    ) => ReturnType<typeof getVersionedCommandBatchIdempotentReplay>;
}): Promise<PreparedStemImportRecoveryResult> {
    const reconciliationKey = key(input.runId, input.batchId);
    const active = reconciliations.get(reconciliationKey);
    if (active) {
        return active;
    }
    const reconciliation = reconcilePreparedStemImportResourcesOnce(input).finally(() => {
        if (reconciliations.get(reconciliationKey) === reconciliation) {
            reconciliations.delete(reconciliationKey);
        }
    });
    reconciliations.set(reconciliationKey, reconciliation);
    return reconciliation;
}

function releasePreparedStemImportResources(input: {
    runId: string;
    stems: readonly PreparedStemImportResource[];
}): void {
    const releasingRegistrations = input.stems.flatMap((stem) => {
        const registrationKey = key(input.runId, stem.audioBufferId);
        const registration = registrations.get(registrationKey);
        return registration ? [{ registrationKey, registration }] : [];
    });
    const settledBatchIds = new Set<string>();
    for (const { registration } of releasingRegistrations) {
        if (registration.recovery) {
            settledBatchIds.add(registration.recovery.batchId);
        }
    }

    const transferableRecoveryBatchIds = Array.from(settledBatchIds).filter((batchId) =>
        [...registrations.entries()].every(
            ([registrationKey, registration]) =>
                !registrationKey.startsWith(`${input.runId}\u0000`) ||
                registration.recovery?.batchId !== batchId ||
                releasingRegistrations.some((candidate) => candidate.registrationKey === registrationKey)
        )
    );

    // One lifecycle mutation removes live assets and every matching recovery
    // capsule together. It must persist before any cleanup owner is detached.
    if (agentRunLifecycle.get(input.runId)) {
        agentRunLifecycle.transferPreparedStemImportResources({
            runId: input.runId,
            assets: releasingRegistrations.map(({ registration }) => ({
                assetId: registration.stem.audioBufferId,
                cleanupOwner: CLEANUP_OWNER,
            })),
            recoveryBatchIds: transferableRecoveryBatchIds,
        });
    }

    for (const { registrationKey, registration } of releasingRegistrations) {
        registration.unregister();
        registrations.delete(registrationKey);
    }
}

async function discardOrphanedPreparedStem(input: {
    runId: string;
    stem: PreparedStemImportResource;
    registrationKey: string;
    registration: PreparedStemImportRegistration;
    runExists: boolean;
}): Promise<void> {
    const { registration, registrationKey, runExists, runId, stem } = input;
    // A registration can outlive a refused atomic transfer because the
    // live store advances before durable persistence. It still owns the
    // physical stem, but must keep that ownership until the live
    // post-transfer snapshot has been made durable. A run that no
    // longer exists — evicted from run history, or already deleted —
    // has no snapshot left to make durable, so the physical discard is
    // the whole of the obligation.
    if (!registration.physicalCleanupCompleted) {
        await preparedStemImportCleanup.discard([stem]);
        registration.physicalCleanupCompleted = true;
    }
    if (runExists && !agentRunLifecycle.retryPersistence(runId)) {
        throw new Error(`Prepared stem transfer run disappeared before durability retry: ${runId}`);
    }
    registration.unregister();
    registrations.delete(registrationKey);
}

async function discardProtectedPreparedStem(
    runId: string,
    stem: PreparedStemImportResource,
    registrationKey: string,
    registration: PreparedStemImportRegistration
): Promise<void> {
    await preparedStemImportCleanup.discard([stem]);
    registration.unregister();
    registrations.delete(registrationKey);
    if (agentRunLifecycle.get(runId)) {
        agentRunLifecycle.forgetTemporaryAsset({
            runId,
            assetId: stem.audioBufferId,
            cleanupOwner: CLEANUP_OWNER,
        });
    }
}

async function cleanupUnprotectedPreparedStem(
    runId: string,
    stem: PreparedStemImportResource,
    assetStatus: string
): Promise<void> {
    if (assetStatus !== 'released') {
        await agentRunCancellation.cleanupTemporaryAsset({
            runId,
            assetId: stem.audioBufferId,
            cleanupOwner: CLEANUP_OWNER,
        });
    }
    const currentAsset = agentRunLifecycle
        .get(runId)
        ?.temporaryAssets.find((candidate) => candidate.assetId === stem.audioBufferId);
    if (currentAsset?.status === 'released') {
        releasePreparedStemImportResources({ runId, stems: [stem] });
    }
}

function getSettledBatchId(registration: PreparedStemImportRegistration | undefined): string | null {
    return registration?.recovery?.batchId ?? null;
}

async function discardSinglePreparedStem(
    runId: string,
    stem: PreparedStemImportResource,
    authority: PreparedStemImportDiscardAuthority
): Promise<string | null> {
    const registrationKey = key(runId, stem.audioBufferId);
    const registration = registrations.get(registrationKey);
    const settledBatchId = getSettledBatchId(registration);
    const run = agentRunLifecycle.get(runId);
    const asset = run?.temporaryAssets.find((candidate) => candidate.assetId === stem.audioBufferId);
    if (registration?.protected && authority === 'generic-release') {
        return settledBatchId;
    }
    if (!asset && registration) {
        await discardOrphanedPreparedStem({
            runId,
            stem,
            registrationKey,
            registration,
            runExists: run !== null,
        });
        return settledBatchId;
    }
    if (registration?.protected) {
        await discardProtectedPreparedStem(runId, stem, registrationKey, registration);
        return settledBatchId;
    }
    if (asset) {
        await cleanupUnprotectedPreparedStem(runId, stem, asset.status);
    }
    return settledBatchId;
}

async function discardPreparedStemImportResourcesWithAuthority(
    input: {
        runId: string;
        stems: readonly PreparedStemImportResource[];
    },
    authority: PreparedStemImportDiscardAuthority
): Promise<void> {
    const settledBatchIds = new Set<string>();
    for (const stem of input.stems) {
        const settledBatchId = await discardSinglePreparedStem(input.runId, stem, authority);
        if (settledBatchId !== null) {
            settledBatchIds.add(settledBatchId);
        }
    }
    forgetSettledRecoveries(input.runId, settledBatchIds);
}

function discardRegisteredPreparedStemImportResources(input: {
    runId: string;
    stems: readonly PreparedStemImportResource[];
}): Promise<void> {
    return discardPreparedStemImportResourcesWithAuthority(input, 'generic-release');
}

function discardPreparedStemImportResourcesAfterVerifiedNoncommit(input: {
    runId: string;
    stems: readonly PreparedStemImportResource[];
}): Promise<void> {
    return discardPreparedStemImportResourcesWithAuthority(input, 'verified-noncommit');
}

export const preparedStemImportResources = {
    register: registerPreparedStemImportResources,
    hydrate: hydratePreparedStemImportResources,
    protect: protectPreparedStemImportResources,
    retainForRecovery: retainPreparedStemImportResourcesForRecovery,
    reconcile: reconcilePreparedStemImportResources,
    release: releasePreparedStemImportResources,
    discard: discardRegisteredPreparedStemImportResources,
    discardAfterVerifiedNoncommit: discardPreparedStemImportResourcesAfterVerifiedNoncommit,
};
