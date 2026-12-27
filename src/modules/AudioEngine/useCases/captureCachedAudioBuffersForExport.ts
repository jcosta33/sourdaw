import { audioBufferCache } from '../stores/audioBufferCache';

type CaptureCachedAudioBuffersForExportInput = {
    bufferIds: string[];
};

export function captureCachedAudioBuffersForExport({ bufferIds }: CaptureCachedAudioBuffersForExportInput) {
    return audioBufferCache.captureBuffersForExport(bufferIds);
}
