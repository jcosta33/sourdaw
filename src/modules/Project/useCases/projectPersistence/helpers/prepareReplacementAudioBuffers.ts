import {
    getAudioContext,
    importCachedAudioBuffers,
    prepareCachedAudioBuffersFromIdb,
} from '#/modules/AudioEngine/useCases';

import { collectProjectAudioBufferIds } from './collectProjectAudioBufferIds';

import type { HydratableProjectData } from './isHydratableProjectData';

export type PreparedEmbeddedAudioBuffers = NonNullable<Awaited<ReturnType<typeof importCachedAudioBuffers>>>;
type PreparedStoredAudioBuffers = NonNullable<Awaited<ReturnType<typeof prepareCachedAudioBuffersFromIdb>>>;
export type PreparedReplacementAudio = {
    preparedEmbeddedBuffers: PreparedEmbeddedAudioBuffers;
    preparedStoredBuffers: PreparedStoredAudioBuffers;
    referencedIds: string[];
};

export async function prepareReplacementAudioBuffers(input: {
    data: HydratableProjectData;
    decodedAudioBuffers: Record<string, AudioBuffer> | undefined;
    decodedDurabilitySources?: Parameters<typeof importCachedAudioBuffers>[0]['decodedDurabilitySources'];
    decodedFreezeProjectIds?: Parameters<typeof importCachedAudioBuffers>[0]['decodedFreezeProjectIds'];
    isCurrent: () => boolean;
    canProceed: () => boolean;
    onError: (error: unknown) => void;
}): Promise<{ status: 'aborted'; cancelStored?: () => void } | ({ status: 'ready' } & PreparedReplacementAudio)> {
    const {
        data,
        decodedAudioBuffers,
        decodedDurabilitySources,
        decodedFreezeProjectIds,
        isCurrent,
        canProceed,
        onError,
    } = input;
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
            decodedDurabilitySources,
            decodedFreezeProjectIds,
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
        onError(error);
        return { status: 'aborted' };
    }

    if (!preparedStoredBuffers || !canProceed()) {
        return { status: 'aborted', cancelStored: preparedStoredBuffers?.cancel };
    }

    return { status: 'ready', preparedEmbeddedBuffers, preparedStoredBuffers, referencedIds };
}
