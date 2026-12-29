import { withProjectAudioStorageLock } from '#/infra/storage/withProjectAudioStorageLock';

import { preparedAudioBufferLifecycle } from './audioBufferCacheLifecycle';
import { serializeBuffer } from './audioBufferCacheResidency';
import { runPreparedAudioStorageWrite } from './audioBufferCacheStorageWrite';

type PersistPreparedBufferInput = {
    id: string;
    buffer: AudioBuffer;
    leaseId?: string;
};

type ReopenPreparedBufferInput = {
    id: string;
    leaseId: string;
    context: Pick<BaseAudioContext, 'createBuffer'>;
};

type ReleasePreparedBufferInput = {
    id: string;
    leaseId: string;
    disposition: 'discard' | 'project-owned';
};

/** Persist one collision-safe prepared owner, then publish its committed PCM for synchronous reads. */
export async function persistPreparedBuffer({ id, buffer, leaseId }: PersistPreparedBufferInput) {
    return runPreparedAudioStorageWrite(id, (runStoragePhase) => {
        const admittedLeaseId = leaseId ?? `prepared-audio-${crypto.randomUUID()}`;
        const data = serializeBuffer(buffer);
        return preparedAudioBufferLifecycle.persist(
            {
                id,
                leaseId: admittedLeaseId,
                data,
            },
            runStoragePhase
        );
    });
}

/** Reconstruct one exact prepared owner without making every playback read async. */
export async function reopenPreparedBuffer({ id, leaseId, context }: ReopenPreparedBufferInput) {
    return runPreparedAudioStorageWrite(id, (runStoragePhase) =>
        preparedAudioBufferLifecycle.reopen({ id, leaseId, context }, runStoragePhase)
    );
}

/** Settle one temporary owner transactionally; project transfer retains PCM. */
export async function releasePreparedBuffer({ id, leaseId, disposition }: ReleasePreparedBufferInput) {
    return runPreparedAudioStorageWrite(id, (runStoragePhase) =>
        preparedAudioBufferLifecycle.release({ id, leaseId, disposition }, runStoragePhase)
    );
}

export async function reclaimPreparedBufferOrphans({
    createdBeforeMs,
    liveLeaseIds,
}: {
    createdBeforeMs: number;
    liveLeaseIds: readonly string[];
}) {
    return withProjectAudioStorageLock(() =>
        preparedAudioBufferLifecycle.reclaimOrphans({ createdBeforeMs, liveLeaseIds })
    );
}
