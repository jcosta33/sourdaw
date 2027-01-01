import {
    getCachedAudioDurabilitySource,
    materializeCachedAudioDurabilitySource,
    persistSerializedToIdb,
    trackCachedAudioDurabilityAttempt,
    type CachedAudioDurabilitySource,
    type CachedAudioPersistenceSettlement,
    type SerializedBuffer,
} from './audioBufferCacheDurability';
import { persistImportedAudioSources } from './audioBufferCacheImport';

import type { ProjectAudioStorageLockScope } from '#/infra/storage/withProjectAudioStorageLock';

export function startCachedAudioDurabilityAttempt(
    id: string,
    source: CachedAudioDurabilitySource,
    scope?: ProjectAudioStorageLockScope
): Promise<boolean> {
    if (getCachedAudioDurabilitySource(id) !== source || !source.isAuthoritative()) {
        return Promise.resolve(false);
    }
    if (source.folderPcm) {
        const revision = source.identity.status === 'candidate' ? source.identity.revision : undefined;
        if (revision === undefined) {
            return Promise.resolve(false);
        }
        return trackCachedAudioDurabilityAttempt(
            id,
            source,
            persistImportedAudioSources([{ id, source }], source.isAuthoritative, scope).then(
                (committed): CachedAudioPersistenceSettlement =>
                    committed ? { status: 'committed', persistenceRevision: revision } : { status: 'failed' }
            )
        );
    }
    let data: SerializedBuffer | undefined;
    try {
        data = materializeCachedAudioDurabilitySource(source);
    } catch (error) {
        void error;
        source.status = 'failed';
        return Promise.resolve(false);
    }
    if (!data) {
        return Promise.resolve(false);
    }
    if (source.identity.status !== 'candidate') {
        source.status = 'failed';
        return Promise.resolve(false);
    }
    return trackCachedAudioDurabilityAttempt(
        id,
        source,
        persistSerializedToIdb({
            id,
            data,
            persistenceRevision: source.identity.revision,
            freezeProjectId: source.freezeProjectId,
            scope,
        })
    );
}
