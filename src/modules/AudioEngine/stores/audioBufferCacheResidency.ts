import { logger } from '#/infra/logger/appLogger';

import { decodeStoredAudioPcm } from '../engine/decodeStoredAudioPcm';
import { isValidPreparedSerializedAudioBuffer } from '../transformers/audioBufferPersistenceIdentity';

import { isAudioBufferCacheConnectionLatched, openAudioBufferCacheDatabase } from './audioBufferCacheConnection';
import { isRehydratableFromStorage, type SerializedBuffer } from './audioBufferCacheDurability';
import { updateAccessTimeInIdb } from './audioBufferCacheRows';
import { isAudioBufferHeld } from './audioBufferResidencyHolds';
import { readHistoryAudioBufferReferences, readLiveAudioBufferReferences } from './liveAudioBufferReferences';

function readStoredPcmRange(blob: Blob, start: number, end: number): Promise<ArrayBuffer> {
    return blob.slice(start, end).arrayBuffer();
}

// Main AudioBuffer cache. Non-project buffers are LRU bounded; buffers needed by
// the active arrangement stay resident because scheduling reads are synchronous:
// those a project load pinned, those the arrangement references now, and those
// an in-flight operation holds. A buffer only the undo history names stays until
// its PCM is durably stored; after that the replay rehydrates it from storage.
const MAX_AUDIO_BUFFER_ENTRIES = 64;
const cache = new Map<string, AudioBuffer>();
const pinnedBufferIds = new Set<string>();
const residentFreezeProjectIdById = new Map<string, number | undefined>();

/** Read-only views for helpers that need the resident set or freeze ownership. */
export const residentAudioBuffers: ReadonlyMap<string, AudioBuffer> = cache;
export const residentFreezeProjectIds: ReadonlyMap<string, number | undefined> = residentFreezeProjectIdById;

export type AudioBufferResidencyObserver = Readonly<{
    recordOrdinaryRuntimeMutation: (id: string) => void;
    recordRuntimeVacated: (id: string) => void;
    recordProjectReservations: (ids: readonly string[]) => void;
}>;

const unconfiguredResidencyObserver: AudioBufferResidencyObserver = {
    recordOrdinaryRuntimeMutation: () => {
        throw new Error('Audio buffer residency prepared observer is not configured.');
    },
    recordRuntimeVacated: () => {
        throw new Error('Audio buffer residency prepared observer is not configured.');
    },
    recordProjectReservations: () => {
        throw new Error('Audio buffer residency prepared observer is not configured.');
    },
};

let preparedObserver = unconfiguredResidencyObserver;

export function installAudioBufferResidencyObserver(observer: AudioBufferResidencyObserver): void {
    preparedObserver = observer;
}

type EvictionProtection = (id: string) => boolean;

function readEvictionProtection(): EvictionProtection {
    const liveReferences = readLiveAudioBufferReferences();
    const historyReferences = readHistoryAudioBufferReferences();
    return (id) =>
        pinnedBufferIds.has(id) ||
        isAudioBufferHeld(id) ||
        liveReferences.has(id) ||
        (historyReferences.has(id) && !isRehydratableFromStorage(id));
}

function findLeastRecentEvictableId(isProtected: EvictionProtection): string | undefined {
    for (const key of cache.keys()) {
        if (!isProtected(key)) {
            return key;
        }
    }
    return undefined;
}

function evictUnprotectedWhile(isOverCapacity: () => boolean): void {
    if (!isOverCapacity()) {
        return;
    }
    const isProtected = readEvictionProtection();
    while (isOverCapacity()) {
        const lruKey = findLeastRecentEvictableId(isProtected);
        if (lruKey === undefined) {
            return;
        }
        evictCachedBuffer(lruKey);
    }
}

const writeListeners = new Set<() => void>();

export function subscribeToAudioCacheWrites(listener: () => void): () => void {
    writeListeners.add(listener);
    return () => {
        writeListeners.delete(listener);
    };
}

export function writeAudioCacheEntry(
    id: string,
    buffer: AudioBuffer,
    freezeProjectId?: number,
    ownershipKnown = false
): void {
    // Promote existing entry to MRU position
    if (cache.has(id)) {
        cache.delete(id);
    } else {
        evictUnprotectedWhile(() => cache.size >= MAX_AUDIO_BUFFER_ENTRIES);
    }
    cache.set(id, buffer);
    if (ownershipKnown) {
        residentFreezeProjectIdById.set(id, freezeProjectId);
    } else {
        residentFreezeProjectIdById.delete(id);
    }

    for (const listener of writeListeners) {
        listener();
    }
}

export function audioCacheSet(id: string, buffer: AudioBuffer, freezeProjectId?: number, ownershipKnown = false): void {
    preparedObserver.recordOrdinaryRuntimeMutation(id);
    writeAudioCacheEntry(id, buffer, freezeProjectId, ownershipKnown);
}

export function writePinnedBufferIds(ids: readonly string[]): void {
    pinnedBufferIds.clear();
    for (const id of ids) {
        pinnedBufferIds.add(id);
    }
    evictUnprotectedWhile(() => cache.size > MAX_AUDIO_BUFFER_ENTRIES);
}

export function replacePinnedBufferIds(ids: readonly string[]): void {
    writePinnedBufferIds(ids);
    preparedObserver.recordProjectReservations(ids);
}

export function deletePinnedReservation(id: string): void {
    pinnedBufferIds.delete(id);
}

export function hasPinnedReservation(id: string): boolean {
    return pinnedBufferIds.has(id);
}

export function audioCacheGet(id: string): AudioBuffer | undefined {
    const buf = cache.get(id);
    if (buf !== undefined) {
        // Promote to MRU position
        cache.delete(id);
        cache.set(id, buf);
    }
    return buf;
}

export function getCachedAudioBuffer(id: string): AudioBuffer | undefined {
    const buf = audioCacheGet(id);
    if (buf) {
        refreshAccessTime(id);
    }
    return buf;
}

export function readResidentAudioBuffer(id: string): AudioBuffer | undefined {
    return cache.get(id);
}

export function hasResidentAudioBuffer(id: string): boolean {
    return cache.has(id);
}

export function readResidentFreezeProjectId(id: string): number | undefined {
    return residentFreezeProjectIdById.get(id);
}

// Waveform peak cache bounded to avoid unbounded memory growth.
// Each entry stores Float32Array peaks for a specific (bufferId, numBins) pair.
// Capped at MAX_WAVEFORM_CACHE_ENTRIES: oldest entries are evicted LRU-style.
const MAX_WAVEFORM_CACHE_ENTRIES = 256;
const waveformCache = new Map<string, Float32Array>();

function waveformCacheSet(key: string, peaks: Float32Array): void {
    if (waveformCache.size >= MAX_WAVEFORM_CACHE_ENTRIES) {
        // Evict oldest entry (Map preserves insertion order)
        const firstKey = waveformCache.keys().next().value;
        if (firstKey !== undefined) {
            waveformCache.delete(firstKey);
        }
    }
    waveformCache.set(key, peaks);
}

/** Coalesce access-time refreshes. Holding one connection stops
 * the read path opening connections, but each read still ran its own readwrite
 * get+put transaction on the object store buffer persistence uses — measured:
 * one persist plus ten reads opened eleven readwrite transactions, and now
 * opens one, because `set()` seeds the
 * stamp from the record it writes and every read inside the window is free.
 *
 * The stamp only has to be accurate enough for the consumer that reads it, and
 * the age-based collector thinks in days (`garbageCollectByAge(maxAgeDays)`),
 * so one committed stamp per window per id keeps it exactly as honest. The
 * window is fixed, not sliding: skipped reads do not move the stamp, so a
 * buffer under continuous access still commits a fresh stamp once per window
 * rather than going quiet. A failed refresh keeps its stamp — it is retried
 * next window, and logged either way. */
const ACCESS_REFRESH_WINDOW_MS = 60_000;
const accessRefreshStampById = new Map<string, number>();

export function seedAccessRefreshStamp(id: string, lastAccessed: number): void {
    accessRefreshStampById.set(id, lastAccessed);
}

export function refreshAccessTime(id: string): void {
    if (isAudioBufferCacheConnectionLatched()) {
        // The stamp has nowhere to go and will not for the life of the page.
        // Without this the refresh keeps calling a permanently-rejecting
        // `openDb()`, logging one warning per resident id per window forever.
        return;
    }
    const now = Date.now();
    const lastRefreshedAt = accessRefreshStampById.get(id);
    if (lastRefreshedAt !== undefined && now - lastRefreshedAt < ACCESS_REFRESH_WINDOW_MS) {
        return;
    }
    accessRefreshStampById.set(id, now);
    updateAccessTimeInIdb(openAudioBufferCacheDatabase, id).catch((error: unknown) => {
        logger.warn('[audioBufferCache] Audio buffer access-time refresh failed', { id, error });
    });
}

export function serializeBuffer(buffer: AudioBuffer): SerializedBuffer {
    const channelData: Float32Array[] = [];
    let sizeInBytes = 0;
    for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
        const data = new Float32Array(buffer.getChannelData(ch));
        channelData.push(data);
        sizeInBytes += data.byteLength;
    }
    return {
        sampleRate: buffer.sampleRate,
        numberOfChannels: buffer.numberOfChannels,
        channelData,
        lastAccessed: Date.now(),
        sizeInBytes,
    };
}

export function createRuntimeBuffer(data: SerializedBuffer): AudioBuffer {
    const [firstChannel] = data.channelData;
    if (firstChannel === undefined) {
        throw new Error('Stored PCM has no channels');
    }
    const buffer = new AudioBuffer({
        length: firstChannel.length,
        numberOfChannels: data.numberOfChannels,
        sampleRate: data.sampleRate,
    });
    for (let channel = 0; channel < data.numberOfChannels; channel++) {
        const samples = data.channelData[channel];
        if (samples === undefined) {
            throw new Error('Stored PCM has too few channels');
        }
        buffer.getChannelData(channel).set(samples);
    }
    return buffer;
}

export function constructStoredRuntimeBuffer(
    data: Parameters<typeof decodeStoredAudioPcm>[0]
): Promise<AudioBuffer | null> {
    return decodeStoredAudioPcm(
        data,
        (numberOfChannels, length, sampleRate) => new AudioBuffer({ numberOfChannels, length, sampleRate }),
        readStoredPcmRange
    );
}

export function isValidSerializedBuffer(data: unknown): data is SerializedBuffer {
    return isValidPreparedSerializedAudioBuffer(data);
}

const mipmapLevel1Cache = new Map<string, Float32Array>();

export function clearWaveformCachesForId(id: string): void {
    mipmapLevel1Cache.delete(id);
    for (const key of waveformCache.keys()) {
        if (key.startsWith(`${id}:`)) {
            waveformCache.delete(key);
        }
    }
}

type WaveformBounds = Readonly<{ start: number; end: number }>;

function readDirectWaveformPeaks(channelData: Float32Array, numBins: number, bounds: WaveformBounds): Float32Array {
    const peaks = new Float32Array(numBins);
    const samplesPerBin = (bounds.end - bounds.start) / numBins;
    // High zoom: read directly from the windowed portion of the buffer.
    for (let bin = 0; bin < numBins; bin++) {
        let peak = 0;
        const start = Math.floor(bounds.start + bin * samplesPerBin);
        const end = Math.floor(Math.min(bounds.start + (bin + 1) * samplesPerBin, bounds.end));
        if (start === end) {
            peak = Math.abs(channelData[start] || 0);
        } else {
            for (let index = start; index < end; index++) {
                const sample = channelData[index];
                if (sample === undefined) {
                    continue;
                }
                const abs = Math.abs(sample);
                if (abs > peak) {
                    peak = abs;
                }
            }
        }
        peaks[bin] = peak;
    }
    return peaks;
}

const MIPMAP_LEVEL1_BLOCK_SIZE = 256;

function readMipmapLevel1(id: string, channelData: Float32Array): Float32Array {
    const existing = mipmapLevel1Cache.get(id);
    if (existing) {
        return existing;
    }
    const mipmapLength = Math.ceil(channelData.length / MIPMAP_LEVEL1_BLOCK_SIZE);
    const mipmap = new Float32Array(mipmapLength);
    for (let index = 0; index < mipmapLength; index++) {
        let peak = 0;
        const start = index * MIPMAP_LEVEL1_BLOCK_SIZE;
        const end = Math.min(start + MIPMAP_LEVEL1_BLOCK_SIZE, channelData.length);
        for (let jIndex = start; jIndex < end; jIndex++) {
            const sample = channelData[jIndex];
            if (sample === undefined) {
                continue;
            }
            const abs = Math.abs(sample);
            if (abs > peak) {
                peak = abs;
            }
        }
        mipmap[index] = peak;
    }
    mipmapLevel1Cache.set(id, mipmap);
    return mipmap;
}

function maxAbsSamplePeak(channelData: Float32Array, start: number, end: number, currentPeak: number): number {
    let peak = currentPeak;
    for (let index = start; index < end; index++) {
        const sample = channelData[index];
        if (sample === undefined) {
            continue;
        }
        const abs = Math.abs(sample);
        if (abs > peak) {
            peak = abs;
        }
    }
    return peak;
}

function readMipmapWaveformPeaks(
    channelData: Float32Array,
    id: string,
    numBins: number,
    bounds: WaveformBounds
): Float32Array {
    const mipmap = readMipmapLevel1(id, channelData);
    const peaks = new Float32Array(numBins);
    const samplesPerBin = (bounds.end - bounds.start) / numBins;
    for (let bin = 0; bin < numBins; bin++) {
        const binStart = Math.floor(bounds.start + bin * samplesPerBin);
        const binEnd =
            bin === numBins - 1
                ? bounds.end
                : Math.floor(Math.min(bounds.start + (bin + 1) * samplesPerBin, bounds.end));
        const firstFullBlock = Math.ceil(binStart / MIPMAP_LEVEL1_BLOCK_SIZE);
        const endFullBlock = Math.floor(binEnd / MIPMAP_LEVEL1_BLOCK_SIZE);
        if (firstFullBlock >= endFullBlock) {
            peaks[bin] = maxAbsSamplePeak(channelData, binStart, binEnd, 0);
            continue;
        }

        let peak = maxAbsSamplePeak(channelData, binStart, firstFullBlock * MIPMAP_LEVEL1_BLOCK_SIZE, 0);
        for (let block = firstFullBlock; block < endFullBlock; block++) {
            const value = mipmap[block];
            if (value !== undefined && value > peak) {
                peak = value;
            }
        }
        peaks[bin] = maxAbsSamplePeak(channelData, endFullBlock * MIPMAP_LEVEL1_BLOCK_SIZE, binEnd, peak);
    }
    return peaks;
}

export function readWaveformPeaks(
    id: string,
    numBins: number,
    windowOpts?: { startSample?: number; endSample?: number }
): Float32Array {
    if (numBins <= 0) {
        return new Float32Array(0);
    }

    const buffer = cache.get(id);
    if (!buffer) {
        return new Float32Array(numBins);
    }

    // Runs before the waveform-cache hit on purpose: a fully cached peak
    // read is still a use of the buffer, and the age-based collector must
    // see it. Coalescing makes this at most one committed
    // stamp per window per id, not one readwrite transaction per paint.
    refreshAccessTime(id);
    return readBufferPeaks(id, buffer, numBins, windowOpts);
}

/** For a view that only shows the buffer: reading it here is not a use, so it neither promotes nor stamps. */
export function peekWaveformPeaks(id: string, numBins: number): Float32Array | null {
    const buffer = cache.get(id);
    if (!buffer) {
        return null;
    }
    if (numBins <= 0) {
        return new Float32Array(0);
    }
    return readBufferPeaks(id, buffer, numBins);
}

function readBufferPeaks(
    id: string,
    buffer: AudioBuffer,
    numBins: number,
    windowOpts?: { startSample?: number; endSample?: number }
): Float32Array {
    const totalSamples = buffer.length;
    const rawStart = windowOpts?.startSample ?? 0;
    const rawEnd = windowOpts?.endSample ?? totalSamples;
    const windowStart = Math.max(0, Math.min(totalSamples, Math.floor(rawStart)));
    const windowEnd = Math.max(windowStart, Math.min(totalSamples, Math.floor(rawEnd)));
    const windowLength = windowEnd - windowStart;

    // Cache key includes the window so trimmed / offset clips don't collide
    // with full-buffer peaks.
    const key = `${id}:${numBins}:${windowStart}:${windowEnd}`;
    const cached = waveformCache.get(key);
    if (cached) {
        return cached;
    }

    if (windowLength <= 0) {
        const empty = new Float32Array(numBins);
        waveformCacheSet(key, empty);
        return empty;
    }

    const channelData = buffer.getChannelData(0);
    const bounds: WaveformBounds = { start: windowStart, end: windowEnd };
    let peaks: Float32Array;
    if (windowLength / numBins >= 256) {
        peaks = readMipmapWaveformPeaks(channelData, id, numBins, bounds);
    } else {
        peaks = readDirectWaveformPeaks(channelData, numBins, bounds);
    }
    waveformCacheSet(key, peaks);
    return peaks;
}

/** Drop every in-memory trace of one buffer id: the decoded buffer, its
 * waveform and mipmap caches, and its access-refresh stamp.
 *
 * The stamp has to go with the rest. It is keyed by id and
 * nothing else prunes it, so leaving it behind retains an entry per buffer the
 * cache no longer holds, and — because the window is fixed rather than sliding
 * — it also suppresses the first refresh for up to a window if the same id
 * comes back. Every site that drops a buffer *by id* goes through here: LRU
 * eviction, the pinned-set rebuild, and all three collectors.
 *
 * `clear()` is the exception and stays hand-written, because it drops
 * everything at once and empties each map rather than walking ids. It has to
 * empty `mipmapLevel1Cache` too — that is the map this helper reaches only
 * via `clearWaveformCachesForId`. */
export function dropCachedBufferEntry(id: string): void {
    cache.delete(id);
    residentFreezeProjectIdById.delete(id);
    clearWaveformCachesForId(id);
    accessRefreshStampById.delete(id);
}

export function evictCachedBuffer(id: string): void {
    preparedObserver.recordRuntimeVacated(id);
    dropCachedBufferEntry(id);
}

export function clearResidencyState(retainedIds?: ReadonlySet<string>): void {
    if (retainedIds) {
        for (const id of cache.keys()) {
            if (!retainedIds.has(id)) {
                dropCachedBufferEntry(id);
            }
        }
        pinnedBufferIds.clear();
        return;
    }
    cache.clear();
    residentFreezeProjectIdById.clear();
    pinnedBufferIds.clear();
    waveformCache.clear();
    // The level-1 mipmap is keyed by id alone and is not bounded. Keeping it
    // across a project transition leaks memory and can draw the previous
    // project's peaks when the incoming project reuses an id.
    mipmapLevel1Cache.clear();
    accessRefreshStampById.clear();
}

export { readStoredPcmRange };
