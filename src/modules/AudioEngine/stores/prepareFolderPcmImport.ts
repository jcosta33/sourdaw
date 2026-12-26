import type { FolderDurabilitySource, FolderPcmPayload, PersistFolderPcm } from '../models/FolderPcmStorage';

export type FolderPcmSource = FolderPcmPayload & {
    persist: PersistFolderPcm;
    shouldContinue?: () => boolean;
    signal?: AbortSignal;
};

export type ImportedAudioBufferEntry = {
    folderPcm?: FolderPcmSource;
    id: string;
    sampleRate: number;
    numberOfChannels: number;
    freezeProjectId?: number;
    resident: AudioBuffer | null;
    readChannels?: () => Float32Array[];
};

export type FolderImportSource = FolderDurabilitySource & {
    channelBytes: number;
    numberOfChannels: number;
    sampleRate: number;
};

function hasFolderSourceNumericShape(source: FolderDurabilitySource): source is FolderImportSource {
    if (!('channelBytes' in source) || !('numberOfChannels' in source) || !('sampleRate' in source)) {
        return false;
    }
    return (
        typeof source.channelBytes === 'number' &&
        typeof source.numberOfChannels === 'number' &&
        typeof source.sampleRate === 'number'
    );
}

function hasValidFolderSourceDimensions(source: FolderDurabilitySource): source is FolderImportSource {
    return (
        hasFolderSourceNumericShape(source) &&
        typeof source.readChannel === 'function' &&
        Number.isSafeInteger(source.channelBytes) &&
        source.channelBytes > 0 &&
        source.channelBytes % Float32Array.BYTES_PER_ELEMENT === 0 &&
        source.channelBytes / Float32Array.BYTES_PER_ELEMENT <= 0xffff_ffff &&
        Number.isInteger(source.numberOfChannels) &&
        source.numberOfChannels > 0 &&
        source.numberOfChannels <= 32 &&
        Number.isFinite(source.sampleRate) &&
        source.sampleRate > 0
    );
}

export function prepareSourceOnlyFolderEntries({
    sources,
    buffers,
    decodedBuffers,
    persistFolderPcm,
    shouldContinue,
    signal,
}: {
    sources: Record<string, FolderDurabilitySource> | undefined;
    buffers: Readonly<Record<string, unknown>>;
    decodedBuffers: Record<string, AudioBuffer> | undefined;
    persistFolderPcm: PersistFolderPcm | undefined;
    shouldContinue: (() => boolean) | undefined;
    signal: AbortSignal | undefined;
}): ImportedAudioBufferEntry[] | null {
    const entries: ImportedAudioBufferEntry[] = [];
    for (const [id, source] of Object.entries(sources ?? {})) {
        if (Object.hasOwn(decodedBuffers ?? {}, id)) {
            continue;
        }
        if (Object.hasOwn(buffers, id) || !persistFolderPcm || !hasValidFolderSourceDimensions(source)) {
            return null;
        }
        entries.push({
            id,
            sampleRate: source.sampleRate,
            numberOfChannels: source.numberOfChannels,
            resident: null,
            folderPcm: {
                data: source,
                persist: persistFolderPcm,
                channelBytes: source.channelBytes,
                numberOfChannels: source.numberOfChannels,
                sampleRate: source.sampleRate,
                shouldContinue,
                signal,
            },
        });
    }
    return entries;
}

export function folderSourceMatchesBuffer(source: FolderDurabilitySource, buffer: AudioBuffer): boolean {
    if (!('channelBytes' in source) && !('numberOfChannels' in source) && !('sampleRate' in source)) {
        return true;
    }
    return (
        hasValidFolderSourceDimensions(source) &&
        source.channelBytes === buffer.length * Float32Array.BYTES_PER_ELEMENT &&
        source.numberOfChannels === buffer.numberOfChannels &&
        source.sampleRate === buffer.sampleRate
    );
}
