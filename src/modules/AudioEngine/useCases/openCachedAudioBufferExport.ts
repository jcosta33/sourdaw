import { audioBufferCache } from '../stores/audioBufferCache';

type OpenCachedAudioBufferExportInput = {
    bufferIds: string[];
};

type ExportCachedAudioBuffer = {
    sampleRate: number;
    numberOfChannels: number;
    channelData: string[];
    freezeProjectId?: number;
};

type OpenCachedAudioBufferExportOutput = {
    exportBuffers: () => Promise<Record<string, ExportCachedAudioBuffer>>;
    release: () => void;
};

/**
 * Pin the audio these ids have now, to pack it later: removing or collecting
 * it meanwhile cannot take it from `exportBuffers`. Call `release` in a
 * `finally`.
 */
export function openCachedAudioBufferExport({
    bufferIds,
}: OpenCachedAudioBufferExportInput): OpenCachedAudioBufferExportOutput {
    return audioBufferCache.openExport(bufferIds);
}
