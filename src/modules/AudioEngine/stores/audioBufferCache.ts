import { clearAudioBufferCache, garbageCollectByAge, garbageCollectFreezeFiles } from './audioBufferCacheCollection';
import { ensureDurableAudioBuffers } from './audioBufferCacheDurabilityAdmission';
import { prepareFromIdb, restoreFromIdb, restoreUnpinnedStoredBuffers } from './audioBufferCacheHydration';
import { cancelPendingImportCandidate, importBuffers } from './audioBufferCacheImport';
import { readRuntimeMaterialPublication } from './audioBufferCacheLifecycle';
import {
    persistPreparedBuffer,
    releasePreparedBuffer,
    reopenPreparedBuffer,
} from './audioBufferCachePreparedOperations';
import { captureBuffersForExport, exportAudioBuffers, openExport } from './audioBufferCacheProjectExport';
import { getCachedAudioBuffer, hasResidentAudioBuffer, readWaveformPeaks } from './audioBufferCacheResidency';
import { readAudioStorageTransitionRevision } from './audioBufferCacheStorageWrite';
import {
    holdCachedAudioBufferForSession,
    removeCachedAudioBuffer,
    setCachedAudioBuffer,
} from './audioBufferCacheWrites';

export type { ExportedAudioBuffer } from './audioBufferCacheArchive';
export { authenticateCheckpointAudioRetentionReceipt } from './audioBufferCacheDurabilityAdmission';
export { openAudioBufferCacheDatabase } from './audioBufferCacheConnection';
export { clearRuntimeAudioBufferCache } from './audioBufferCacheLifecycle';
export { reclaimPreparedBufferOrphans } from './audioBufferCachePreparedOperations';
export { garbageCollectAudioBufferCacheBySize } from './audioBufferCacheCollection';

export const audioBufferCache = {
    get: getCachedAudioBuffer,
    readRuntimeMaterialPublication: readRuntimeMaterialPublication,
    set: setCachedAudioBuffer,
    holdForSession: holdCachedAudioBufferForSession,
    remove: removeCachedAudioBuffer,
    has: hasResidentAudioBuffer,
    ensureDurable: ensureDurableAudioBuffers,
    persistPreparedBuffer: persistPreparedBuffer,
    reopenPreparedBuffer: reopenPreparedBuffer,
    releasePreparedBuffer: releasePreparedBuffer,
    getWaveformPeaks: readWaveformPeaks,
    captureBuffersForExport: captureBuffersForExport,
    openExport: openExport,
    restoreFromIdb: restoreFromIdb,
    prepareFromIdb: prepareFromIdb,
    readTransitionRevision: readAudioStorageTransitionRevision,
    restoreUnpinned: restoreUnpinnedStoredBuffers,
    clear: clearAudioBufferCache,
    cancelPendingImport: cancelPendingImportCandidate,
    importBuffers: importBuffers,
    garbageCollectFreezeFiles: garbageCollectFreezeFiles,
    garbageCollectByAge: garbageCollectByAge,
    exportBuffers: exportAudioBuffers,
};
