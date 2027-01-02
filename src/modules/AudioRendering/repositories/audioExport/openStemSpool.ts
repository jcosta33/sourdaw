import { logger } from '#/infra/logger/appLogger';

import { type ExportAudioSource } from '../../models/ExportAudioSource';
import { readExportPcmBlock } from '../audioEncoders/readExportPcmBlock';

import { NO_STEM_SPOOL_SPACE, STEM_SPOOL_BYTES_PER_SAMPLE, STEM_SPOOL_LOCK_PREFIX } from './stemSpoolLaw';

const CHUNK_FRAMES = 65_536;

function unavailable(cause: unknown): Error {
    const reason = cause instanceof Error || cause instanceof DOMException ? ` (${cause.message})` : '';
    let advice = '';
    if (cause instanceof DOMException && cause.name === 'QuotaExceededError') {
        advice = ' Free some disk space and try again.';
    }
    return new Error(`${NO_STEM_SPOOL_SPACE}, and it could not be used${reason}.${advice}`, { cause });
}

/** Resolves once the lock is held; the returned function gives it back. */
async function holdLock(name: string): Promise<() => Promise<void>> {
    const granted = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const request = navigator.locks.request(name, () => {
        granted.resolve();
        return released.promise;
    });
    request.catch(granted.reject);
    await granted.promise;
    return async () => {
        released.resolve();
        await request;
    };
}

async function writeSpoolFile(input: {
    root: FileSystemDirectoryHandle;
    name: string;
    source: ExportAudioSource;
    checkCancelled: () => void;
}): Promise<void> {
    const { source, checkCancelled } = input;
    const handle = await input.root.getFileHandle(input.name, { create: true });
    const writable = await handle.createWritable();
    const chunk = new Float32Array(Math.min(CHUNK_FRAMES, source.length));
    try {
        for (let channel = 0; channel < source.numberOfChannels; channel++) {
            for (let start = 0; start < source.length; start += CHUNK_FRAMES) {
                checkCancelled();
                const length = Math.min(CHUNK_FRAMES, source.length - start);
                const block = readExportPcmBlock({ source, start, length })[channel];
                if (!block) {
                    throw new Error('Invalid export PCM block.');
                }
                chunk.set(block);
                await writable.write(chunk.subarray(0, length));
            }
        }
        await writable.close();
    } catch (error) {
        // The failure that stopped the write is the one to report.
        await writable
            .abort()
            .catch((abortError: unknown) => logger.debug('A stem spool write was not aborted', abortError));
        throw error;
    }
}

async function readSpoolFile(input: {
    root: FileSystemDirectoryHandle;
    name: string;
    length: number;
    numberOfChannels: number;
    checkCancelled: () => void;
}): Promise<Float32Array[]> {
    const { length, checkCancelled } = input;
    const handle = await input.root.getFileHandle(input.name);
    const file = await handle.getFile();
    const channels: Float32Array[] = [];
    for (let channel = 0; channel < input.numberOfChannels; channel++) {
        const samples = new Float32Array(length);
        for (let start = 0; start < length; start += CHUNK_FRAMES) {
            checkCancelled();
            const from = (channel * length + start) * STEM_SPOOL_BYTES_PER_SAMPLE;
            const to = from + Math.min(CHUNK_FRAMES, length - start) * STEM_SPOOL_BYTES_PER_SAMPLE;
            samples.set(new Float32Array(await file.slice(from, to).arrayBuffer()), start);
        }
        channels.push(samples);
    }
    return channels;
}

type MixSpoolState = {
    name: string;
    length: number;
    numberOfChannels: number;
    sampleRate: number;
};

async function readMixChunk(input: {
    prevFile: File | undefined;
    previous: MixSpoolState | undefined;
    channel: number;
    start: number;
    count: number;
    chunk: Float32Array;
}): Promise<void> {
    const { prevFile, previous, channel, start, count, chunk } = input;
    if (!previous || !prevFile || channel >= previous.numberOfChannels || start >= previous.length) {
        chunk.fill(0, 0, count);
        return;
    }
    const prevCount = Math.min(count, previous.length - start);
    const from = (channel * previous.length + start) * STEM_SPOOL_BYTES_PER_SAMPLE;
    const to = from + prevCount * STEM_SPOOL_BYTES_PER_SAMPLE;
    chunk.set(new Float32Array(await prevFile.slice(from, to).arrayBuffer()));
    if (prevCount < count) {
        chunk.fill(0, prevCount, count);
    }
}

function addSourceChunk(input: {
    source: ExportAudioSource;
    sourceGain: number;
    channel: number;
    start: number;
    count: number;
    chunk: Float32Array;
}): void {
    const { source, sourceGain, channel, start, count, chunk } = input;
    if (channel >= source.numberOfChannels || start >= source.length) {
        return;
    }
    const srcCount = Math.min(count, source.length - start);
    const block = readExportPcmBlock({ source, start, length: srcCount })[channel];
    if (!block) {
        throw new Error('Invalid export PCM block.');
    }
    for (let index = 0; index < srcCount; index++) {
        const sample = block[index];
        if (sample !== undefined && Number.isFinite(sample)) {
            chunk[index] = (chunk[index] ?? 0) + sample * sourceGain;
        }
    }
}

async function writeStemMixFile(input: {
    root: FileSystemDirectoryHandle;
    name: string;
    previous?: MixSpoolState;
    source: ExportAudioSource;
    sourceGain: number;
    length: number;
    numberOfChannels: number;
    checkCancelled: () => void;
}): Promise<void> {
    const { root, name, previous, source, sourceGain, length, numberOfChannels, checkCancelled } = input;
    let prevFile: File | undefined;
    if (previous) {
        prevFile = await (await root.getFileHandle(previous.name)).getFile();
    }
    const handle = await root.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    const chunk = new Float32Array(Math.min(CHUNK_FRAMES, length));
    try {
        for (let channel = 0; channel < numberOfChannels; channel++) {
            for (let start = 0; start < length; start += CHUNK_FRAMES) {
                checkCancelled();
                const count = Math.min(CHUNK_FRAMES, length - start);
                await readMixChunk({ prevFile, previous, channel, start, count, chunk });
                addSourceChunk({ source, sourceGain, channel, start, count, chunk });
                await writable.write(chunk.subarray(0, count));
            }
        }
        await writable.close();
    } catch (error) {
        // The failure that stopped the write is the one to report.
        await writable
            .abort()
            .catch((abortError: unknown) => logger.debug('A stem spool mix write was not aborted', abortError));
        throw error;
    }
}

function createMemorySource(shape: {
    length: number;
    numberOfChannels: number;
    sampleRate: number;
    gain?: number;
    channels: Float32Array[];
}): ExportAudioSource {
    const { length, numberOfChannels, sampleRate, gain, channels } = shape;
    return {
        length,
        numberOfChannels,
        sampleRate,
        gain,
        getChannelData: (channel) => {
            const samples = channels[channel];
            if (!samples) {
                throw new Error('Export PCM reader is unavailable.');
            }
            return samples;
        },
    };
}

async function readSpoolSource(input: {
    root: FileSystemDirectoryHandle;
    name: string;
    length: number;
    numberOfChannels: number;
    sampleRate: number;
    gain?: number;
    checkCancelled: () => void;
}): Promise<ExportAudioSource> {
    let channels: Float32Array[];
    try {
        channels = await readSpoolFile(input);
    } catch (error) {
        input.checkCancelled();
        throw unavailable(error);
    }
    return createMemorySource({
        length: input.length,
        numberOfChannels: input.numberOfChannels,
        sampleRate: input.sampleRate,
        gain: input.gain,
        channels,
    });
}

async function accumulateSpoolMix(input: {
    root: FileSystemDirectoryHandle;
    files: Set<string>;
    nextName: string;
    previous: MixSpoolState | undefined;
    source: ExportAudioSource;
    remove: (name: string) => Promise<void>;
    checkCancelled: () => void;
}): Promise<MixSpoolState> {
    const { root, files, nextName, previous, source, remove, checkCancelled } = input;
    const sourceGain = source.gain ?? 1;
    if (!Number.isFinite(sourceGain) || sourceGain < 0) {
        throw new Error('Invalid export PCM gain.');
    }
    let nextLength = source.length;
    let nextChannels = source.numberOfChannels;
    let nextSampleRate = source.sampleRate;
    if (previous) {
        nextLength = Math.max(previous.length, source.length);
        nextChannels = Math.max(previous.numberOfChannels, source.numberOfChannels);
        nextSampleRate = previous.sampleRate;
    }
    files.add(nextName);
    try {
        await writeStemMixFile({
            root,
            name: nextName,
            previous,
            source,
            sourceGain,
            length: nextLength,
            numberOfChannels: nextChannels,
            checkCancelled,
        });
    } catch (error) {
        checkCancelled();
        throw unavailable(error);
    }
    if (previous) {
        await remove(previous.name).catch((error: unknown) =>
            logger.debug(`Stem spool ${previous.name} not removed`, error)
        );
    }
    return {
        name: nextName,
        length: nextLength,
        numberOfChannels: nextChannels,
        sampleRate: nextSampleRate,
    };
}

/**
 * One export's temporary float PCM in OPFS, one file per stem, planar, written and read back in bounded
 * chunks. A Web Lock held until `dispose` marks the files as live.
 */
export async function openStemSpool(checkCancelled: () => void) {
    const owner = crypto.randomUUID();
    let root: FileSystemDirectoryHandle;
    let releaseLock: () => Promise<void>;
    try {
        root = await navigator.storage.getDirectory();
        releaseLock = await holdLock(`${STEM_SPOOL_LOCK_PREFIX}${owner}`);
    } catch (error) {
        throw unavailable(error);
    }
    const files = new Set<string>();
    let written = 0;
    let mix: MixSpoolState | undefined;

    async function remove(name: string): Promise<void> {
        await root.removeEntry(name);
        files.delete(name);
    }

    return {
        /** Add one borrowed stem into the ping-pong mix spool in bounded chunks. */
        async accumulateMix(source: ExportAudioSource): Promise<void> {
            mix = await accumulateSpoolMix({
                root,
                files,
                nextName: `stem-spool-${owner}-${written++}.pcm`,
                previous: mix,
                source,
                remove,
                checkCancelled,
            });
        },
        /** Read the accumulated mix once and remove its spool file. */
        async readMix(): Promise<ExportAudioSource | undefined> {
            if (!mix) {
                return undefined;
            }
            const current = mix;
            const source = await readSpoolSource({ root, ...current, checkCancelled });
            mix = undefined;
            await remove(current.name).catch((error: unknown) =>
                logger.debug(`Stem spool ${current.name} not removed`, error)
            );
            return source;
        },
        /** Copy one borrowed stem to disk. */
        async write(source: ExportAudioSource) {
            const name = `stem-spool-${owner}-${written++}.pcm`;
            const { length, numberOfChannels, sampleRate, gain } = source;
            files.add(name);
            try {
                await writeSpoolFile({ root, name, source, checkCancelled });
            } catch (error) {
                checkCancelled();
                throw unavailable(error);
            }
            return {
                /** The whole stem in memory, as the source it was. */
                read: () => readSpoolSource({ root, name, length, numberOfChannels, sampleRate, gain, checkCancelled }),
                remove: () => remove(name),
            };
        },
        /** Remove whatever is left and give the lock back. */
        async dispose(): Promise<void> {
            for (const name of files) {
                // A name whose file was never created has nothing to remove; a real leftover is swept later.
                await remove(name).catch((error: unknown) => logger.debug(`Stem spool ${name} not removed`, error));
            }
            await releaseLock();
        },
    };
}
