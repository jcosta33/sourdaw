import { DEFAULT_STAGE_RECOVERY_PREFIX } from '../../repositories/durableAssetRepository';

function getDefaultStageRecoveryId(leaseId: string): string {
    return `${DEFAULT_STAGE_RECOVERY_PREFIX}${leaseId}`;
}

// Reserve durable operations when called, not when a per-instance predecessor
// settles, so a handoff cannot overtake staging already accepted by any transfer.
let durableOwnerOperationTail: Promise<void> = Promise.resolve();

function runDurableOwnerOperation<Result>(operation: () => Promise<Result>): Promise<Result> {
    const task = durableOwnerOperationTail.then(operation);
    durableOwnerOperationTail = task.then(
        () => undefined,
        () => undefined
    );
    return task;
}

// A pending confirmation outlives the transport object that happened to stage
// its bytes. Keep one live owner per exact default recovery until that caller
// promotes or releases it. A renderer restart clears this process registry, so
// abandoned stages still follow durable default-release recovery on startup.
const liveStageRecoveryOwnerById = new Map<string, string>();

function protectLiveStageRecovery(ownerId: string, recoveryId: string): void {
    if (!liveStageRecoveryOwnerById.has(recoveryId)) {
        liveStageRecoveryOwnerById.set(recoveryId, ownerId);
    }
}

function releaseLiveStageRecovery(recoveryId: string): void {
    liveStageRecoveryOwnerById.delete(recoveryId);
}

function getLiveStageRecoveries(ownerId: string): ReadonlySet<string> {
    const recoveries = new Set<string>();
    for (const [recoveryId, protectedOwnerId] of liveStageRecoveryOwnerById) {
        if (protectedOwnerId === ownerId) {
            recoveries.add(recoveryId);
        }
    }
    return recoveries;
}

function rebindLiveStageRecoveries(previousOwnerId: string, nextOwnerId: string): void {
    for (const [recoveryId, protectedOwnerId] of liveStageRecoveryOwnerById) {
        if (protectedOwnerId === previousOwnerId) {
            liveStageRecoveryOwnerById.set(recoveryId, nextOwnerId);
        }
    }
}

export const durableOwnerRegistry = Object.freeze({
    getDefaultStageRecoveryId,
    runDurableOwnerOperation,
    protectLiveStageRecovery,
    releaseLiveStageRecovery,
    getLiveStageRecoveries,
    rebindLiveStageRecoveries,
});
