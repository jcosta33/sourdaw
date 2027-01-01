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

function folderSourceMatchesBuffer(source: FolderDurabilitySource, buffer: AudioBuffer): boolean {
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

type DecodedFolderEntriesInput = {
    decodedBuffers: Record<string, AudioBuffer> | undefined;
    sources: Record<string, FolderDurabilitySource> | undefined;
    freezeProjectIds: Record<string, number> | undefined;
    persistFolderPcm: PersistFolderPcm | undefined;
    shouldContinue: (() => boolean) | undefined;
    signal: AbortSignal | undefined;
};

function readDecodedFolderMetadata(
    id: string,
    buffer: AudioBuffer,
    input: DecodedFolderEntriesInput
): { authenticatedSource: FolderDurabilitySource | undefined; freezeProjectId: number | undefined } | null {
    const { sources, freezeProjectIds } = input;
    const authenticatedSource = sources && Object.hasOwn(sources, id) ? sources[id] : undefined;
    if (authenticatedSource && !folderSourceMatchesBuffer(authenticatedSource, buffer)) {
        return null;
    }
    const freezeProjectId = freezeProjectIds && Object.hasOwn(freezeProjectIds, id) ? freezeProjectIds[id] : undefined;
    if (freezeProjectId !== undefined && (!Number.isSafeInteger(freezeProjectId) || freezeProjectId < 0)) {
        return null;
    }
    return { authenticatedSource, freezeProjectId };
}

function prepareDecodedFolderEntry(
    id: string,
    buffer: AudioBuffer,
    input: DecodedFolderEntriesInput
): ImportedAudioBufferEntry | null {
    const { persistFolderPcm, shouldContinue, signal } = input;
    if (buffer.numberOfChannels <= 0 || buffer.length === 0) {
        return null;
    }
    const metadata = readDecodedFolderMetadata(id, buffer, input);
    if (!metadata) {
        return null;
    }
    const { authenticatedSource, freezeProjectId } = metadata;
    const entry: ImportedAudioBufferEntry = {
        id,
        sampleRate: buffer.sampleRate,
        numberOfChannels: buffer.numberOfChannels,
        freezeProjectId,
        resident: buffer,
    };
    if (authenticatedSource && persistFolderPcm) {
        entry.folderPcm = {
            data: authenticatedSource,
            persist: persistFolderPcm,
            channelBytes: buffer.length * Float32Array.BYTES_PER_ELEMENT,
            numberOfChannels: buffer.numberOfChannels,
            sampleRate: buffer.sampleRate,
            shouldContinue,
            signal,
        };
    } else {
        const immutableChannels = Array.from(
            { length: buffer.numberOfChannels },
            (_, channel) => new Float32Array(buffer.getChannelData(channel))
        );
        entry.readChannels = () => immutableChannels;
    }
    return entry;
}

export function prepareDecodedFolderEntries(input: DecodedFolderEntriesInput): ImportedAudioBufferEntry[] | null {
    const entries: ImportedAudioBufferEntry[] = [];
    for (const [id, buffer] of Object.entries(input.decodedBuffers ?? {})) {
        if (input.shouldContinue?.() === false) {
            return null;
        }
        const entry = prepareDecodedFolderEntry(id, buffer, input);
        if (!entry) {
            return null;
        }
        entries.push(entry);
    }
    return entries;
}
