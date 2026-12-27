import { audioBufferCache } from '../stores/audioBufferCache';

import type { ExportableAudioBuffer } from '../stores/audioBufferCacheBinaryExport';

type OpenCachedAudioBufferExportInput = {
    bufferIds: string[];
};

type OpenCachedAudioBufferExportOutput = {
    exportBuffers: () => Promise<Record<string, ExportableAudioBuffer>>;
    release: () => void;
};

/**
 * Pin the audio these ids have now, to pack and stream it later: removing,
 * replacing or collecting it meanwhile cannot take it from `exportBuffers`.
 * Call `release` in a `finally`, once the writer has finished reading.
 */
export function openCachedAudioBufferExport({
    bufferIds,
}: OpenCachedAudioBufferExportInput): OpenCachedAudioBufferExportOutput {
    return audioBufferCache.openExport(bufferIds);
}
