import { LEVAIN_SAMPLE_CHUNK_FLOATS } from '#/infra/audioWorklet/levainSampleChunk';
import { LEVAIN_ZONE_DESCRIPTOR_CHUNK_SIZE } from '#/infra/audioWorklet/levainZoneDescriptorChunk';
import { LEVAIN_ZONE_TABLE_CHUNK_ENTRIES } from '#/infra/audioWorklet/levainZoneTableChunk';

import { describeZoneDescriptor } from './describeZoneDescriptor';

import type { LevainZoneDescriptor } from '#/infra/audioWorklet/levainZoneDescriptorChunk';
import type { LevainZoneSpan, LevainZoneTableBuilder, LevainZoneTables } from '../../models/LevainZoneTables';
import type { DecodedBank } from './createDecodedBankResource';
import type { ChunkPacer } from './sampleBankChunkBudget';

type UploadSampleInput = {
    nodePort: MessagePort;
    loadToken: number;
    sampleId: number;
    decoded: { data: Float32Array; frameCount: number; channels: number; sampleRate: number };
    pacer: ChunkPacer;
};

/**
 * Post one decoded sample as `beginSample`, its PCM in `sampleChunk` messages
 * of at most `LEVAIN_SAMPLE_CHUNK_FLOATS` floats, then `sealSample`, in that
 * order on one port. The worklet reserves the sample's storage once at begin
 * and copies one chunk per message, so no message holds the render thread for a
 * whole sample's copy.
 *
 * Each chunk is a copy of its slice, transferred: posting a view of the bank's
 * shared buffer would clone the whole underlying buffer, and the decoded bank
 * stays cached for later loads, so its own buffer cannot be handed away.
 *
 * Each chunk waits for a slot from `pacer`, so the worklet never holds more
 * than `LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT` queued chunks and cannot drain a long
 * run of them between two render quanta.
 */
async function uploadSampleInChunks({
    nodePort,
    loadToken,
    sampleId,
    decoded,
    pacer,
}: UploadSampleInput): Promise<void> {
    nodePort.postMessage({
        type: 'beginSample',
        loadToken,
        sampleId,
        frameCount: decoded.frameCount,
        channels: decoded.channels,
        sampleRate: decoded.sampleRate,
    });
    for (let offset = 0; offset < decoded.data.length; offset += LEVAIN_SAMPLE_CHUNK_FLOATS) {
        const post = await pacer.reserve({ kind: 'sample', sampleId, floatOffset: offset });
        post(() => {
            const data = decoded.data.slice(offset, offset + LEVAIN_SAMPLE_CHUNK_FLOATS);
            nodePort.postMessage({ type: 'sampleChunk', loadToken, sampleId, floatOffset: offset, data }, [
                data.buffer,
            ]);
        });
    }
    nodePort.postMessage({ type: 'sealSample', loadToken, sampleId });
}

function createZoneTableRequest(
    zones: readonly LevainZoneSpan[],
    dimensions: { numArticulations: number; numMics: number },
    velocityFallback: boolean | undefined
): Parameters<LevainZoneTableBuilder>[0] {
    const request: Parameters<LevainZoneTableBuilder>[0] = { zones, ...dimensions };
    if (velocityFallback) {
        request.velocityFallback = true;
    }
    return request;
}

type UploadZoneTablesInput = {
    nodePort: MessagePort;
    loadToken: number;
    dimensions: { numArticulations: number; numMics: number };
    tables: LevainZoneTables;
    pacer: ChunkPacer;
};

/**
 * Post a bank's zone tables as `reserveZoneTables`, then the LUT and the arena
 * in `zoneTableChunk` messages of at most `LEVAIN_ZONE_TABLE_CHUNK_ENTRIES`
 * entries, then `sealZoneTables`, in that order on one port. The worklet
 * reserves the tables once and appends one checked chunk per message, so no
 * message builds or copies whole tables on the render thread. Each chunk is a
 * transferred copy of its slice and waits for a credit from `pacer`, the
 * budget the sample chunks share.
 */
async function uploadZoneTables({
    nodePort,
    loadToken,
    dimensions,
    tables,
    pacer,
}: UploadZoneTablesInput): Promise<void> {
    if (tables.lut.length % 2 !== 0) {
        throw new Error('Levain zone-table builder returned a LUT that is not (offset, count) pairs');
    }
    nodePort.postMessage({
        type: 'reserveZoneTables',
        loadToken,
        numArticulations: dimensions.numArticulations,
        numMics: dimensions.numMics,
        lutEntries: tables.lut.length / 2,
        arenaEntries: tables.arena.length,
    });
    await uploadZoneTableInChunks({
        nodePort,
        loadToken,
        table: 'lut',
        words: tables.lut,
        wordsPerEntry: 2,
        pacer,
    });
    await uploadZoneTableInChunks({
        nodePort,
        loadToken,
        table: 'arena',
        words: tables.arena,
        wordsPerEntry: 1,
        pacer,
    });
    nodePort.postMessage({ type: 'sealZoneTables', loadToken });
}

type UploadZoneTableChunksInput = {
    nodePort: MessagePort;
    loadToken: number;
    table: 'lut' | 'arena';
    words: Uint32Array;
    wordsPerEntry: number;
    pacer: ChunkPacer;
};

async function uploadZoneTableInChunks({
    nodePort,
    loadToken,
    table,
    words,
    wordsPerEntry,
    pacer,
}: UploadZoneTableChunksInput): Promise<void> {
    const chunkWords = LEVAIN_ZONE_TABLE_CHUNK_ENTRIES * wordsPerEntry;
    for (let offset = 0; offset < words.length; offset += chunkWords) {
        const start = offset / wordsPerEntry;
        const post = await pacer.reserve({ kind: 'zone', table, start });
        post(() => {
            const data = words.slice(offset, offset + chunkWords);
            nodePort.postMessage({ type: 'zoneTableChunk', loadToken, table, start, data }, [data.buffer]);
        });
    }
}

type UploadZoneDescriptorsInput = {
    bank: DecodedBank;
    sampleIdMap: ReadonlyMap<string, number>;
    nodePort: MessagePort;
    loadToken: number;
    pacer: ChunkPacer;
    signal?: AbortSignal;
};

async function uploadZoneDescriptors({
    bank,
    sampleIdMap,
    nodePort,
    loadToken,
    pacer,
    signal,
}: UploadZoneDescriptorsInput): Promise<LevainZoneSpan[]> {
    const zoneSpans: LevainZoneSpan[] = [];
    let zoneId = 0;
    let descriptors: LevainZoneDescriptor[] = [];
    for (const bankZone of bank.zones) {
        signal?.throwIfAborted();
        const { zone, articulationId } = bankZone;
        descriptors.push(describeZoneDescriptor({ bank, sampleIdMap, bankZone, zoneId }));
        const span: LevainZoneSpan = {
            zoneId,
            articulationId,
            micId: zone.micId,
            loKey: zone.loKey,
            hiKey: zone.hiKey,
            loVel: zone.loVel,
            hiVel: zone.hiVel,
        };
        if (zone.isRelease) {
            span.isRelease = true;
        }
        zoneSpans.push(span);
        zoneId++;
        if (descriptors.length === LEVAIN_ZONE_DESCRIPTOR_CHUNK_SIZE) {
            const start = zoneId - descriptors.length;
            const post = await pacer.reserve({ kind: 'descriptor', start });
            post(() => {
                nodePort.postMessage({ type: 'zoneDescriptorChunk', loadToken, start, descriptors });
            });
            descriptors = [];
        }
    }
    if (descriptors.length > 0) {
        const start = zoneId - descriptors.length;
        const post = await pacer.reserve({ kind: 'descriptor', start });
        post(() => {
            nodePort.postMessage({ type: 'zoneDescriptorChunk', loadToken, start, descriptors });
        });
    }
    return zoneSpans;
}

export const sampleBankUploads = {
    uploadSampleInChunks,
    createZoneTableRequest,
    uploadZoneTables,
    uploadZoneDescriptors,
};
