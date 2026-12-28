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
 * Pin the export's reads: resident buffers stay referenced by `exportBuffers`,
 * and stored rows for these ids are kept from removal or collection while the
 * read is open. Call `release` in a `finally`, once the writer has finished
 * reading.
 */
export function openCachedAudioBufferExport({
    bufferIds,
}: OpenCachedAudioBufferExportInput): OpenCachedAudioBufferExportOutput {
    return audioBufferCache.openExport(bufferIds);
}
