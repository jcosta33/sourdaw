import {
    getAudioContext,
    getCachedAudioBuffer,
    importCachedAudioBuffers,
    prepareCachedAudioBuffersFromIdb,
} from '#/modules/AudioEngine/useCases';

import { projectOriginalMediaPort } from '../../../ports/projectOriginalMediaPort';
import { type PreparedProjectDirectoryRead } from '../projectDirectoryRead';

type PreparedBrowserFallbackAudio =
    | { publish: () => number; cancel: () => void }
    | { publish: () => number; cancel: () => void; persist: () => Promise<boolean> };

function pickMissingEntries<TValue>(
    record: Record<string, TValue> | undefined,
    missingIds: ReadonlySet<string>
): Record<string, TValue> {
    if (!record) {
        return {};
    }
    const picked: Record<string, TValue> = {};
    for (const [id, value] of Object.entries(record)) {
        if (missingIds.has(id)) {
            picked[id] = value;
        }
    }
    return picked;
}

/**
 * Restore missing original media additively, load browser-cached PCM first, and import only
 * referenced buffers missing from the browser cache out of the prepared project folder.
 */
export async function prepareBrowserAudioWithFolderFallback({
    directory,
    referencedBufferIds,
    signal,
    isTransactionCurrent,
}: {
    directory: PreparedProjectDirectoryRead;
    referencedBufferIds: string[];
    signal: AbortSignal;
    isTransactionCurrent: () => boolean;
}): Promise<PreparedBrowserFallbackAudio | null> {
    if (directory.media.size > 0) {
        await projectOriginalMediaPort.restore(
            directory.projectId,
            directory.media,
            isTransactionCurrent,
            'committed-folder'
        );
        if (!isTransactionCurrent()) {
            return null;
        }
    }

    const preparedIdb = await prepareCachedAudioBuffersFromIdb({
        audioContext: getAudioContext(),
        bufferIds: referencedBufferIds,
        shouldContinue: isTransactionCurrent,
    });
    if (!preparedIdb || !isTransactionCurrent()) {
        preparedIdb?.cancel();
        return null;
    }

    preparedIdb.publish();
    const missingIds = new Set(referencedBufferIds.filter((id) => !getCachedAudioBuffer({ bufferId: id })));
    const fallbackDecoded = pickMissingEntries(directory.decodedAudioBuffers, missingIds);
    const decodedIds = new Set(Object.keys(fallbackDecoded));
    const fallbackSources = pickMissingEntries(directory.decodedDurabilitySources, decodedIds);
    const fallbackFrozen = pickMissingEntries(directory.frozenAudioBuffers, missingIds);

    const hasFallback =
        Object.keys(fallbackDecoded).length > 0 ||
        Object.keys(fallbackSources).length > 0 ||
        Object.keys(fallbackFrozen).length > 0;
    if (!hasFallback) {
        return { publish: () => 0, cancel: () => {} };
    }

    const fallbackPrepared = await importCachedAudioBuffers({
        audioContext: getAudioContext(),
        buffers: fallbackFrozen,
        decodedBuffers: fallbackDecoded,
        decodedDurabilitySources: Object.keys(fallbackSources).length > 0 ? fallbackSources : undefined,
        signal,
        shouldContinue: isTransactionCurrent,
    });
    if (!fallbackPrepared || !isTransactionCurrent()) {
        return null;
    }

    return {
        publish: () => fallbackPrepared.publish(),
        cancel: () => {},
        persist: () => fallbackPrepared.persist(),
    };
}
