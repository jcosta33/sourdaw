import { persistFolderPcm } from '../repositories/folderPcmStorage';
import { type ExportedAudioBuffer, audioBufferCache } from '../stores/audioBufferCache';

type ImportCachedAudioBuffersInput = {
    audioContext: BaseAudioContext;
    /** Base64 PCM read back out of a `.sourdaw` file. */
    buffers: Record<string, ExportedAudioBuffer>;
    /** Buffers the caller already decoded — no encode/decode round trip. */
    decodedBuffers?: Record<string, AudioBuffer>;
    decodedDurabilitySources?: Parameters<typeof audioBufferCache.importBuffers>[0]['decodedDurabilitySources'];
    cacheIds?: string[];
    signal?: AbortSignal;
    shouldContinue?: () => boolean;
};

type ImportCachedAudioBuffersOutput = Promise<ReturnType<typeof audioBufferCache.importBuffers>>;

export function importCachedAudioBuffers({
    audioContext,
    buffers,
    decodedBuffers,
    decodedDurabilitySources,
    cacheIds,
    signal,
    shouldContinue,
}: ImportCachedAudioBuffersInput): ImportCachedAudioBuffersOutput {
    return Promise.resolve(
        audioBufferCache.importBuffers({
            context: audioContext,
            buffers,
            decodedBuffers,
            decodedDurabilitySources,
            persistFolderPcm,
            cacheIds,
            signal,
            shouldContinue,
        })
    );
}
