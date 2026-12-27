import type { LevainInstance } from '../wasm/daw_dsp.js';
import type { LevainSampleChunkMsg, LevainZoneTableChunkMsg } from './levainProcessorMessages';

/**
 * Cached views over WASM linear memory and the bounded copy+commit operations
 * for sample chunks and zone-table chunks. A view is rebuilt only when
 * `memory.grow()` detaches its buffer, so steady-state uploads allocate
 * nothing beyond the acknowledgement message the worklet already posts.
 */
export class LevainUploadWindow {
    private readonly port: MessagePort;
    private memoryFloats: Float32Array | null = null;
    private memoryFloatsBuffer: ArrayBufferLike | null = null;
    private memoryWords: Uint32Array | null = null;
    private memoryWordsBuffer: ArrayBufferLike | null = null;

    constructor(port: MessagePort) {
        this.port = port;
    }

    /**
     * Copy one chunk into the storage `beginSample` reserved. The engine says
     * where it goes and how much it takes (at most one chunk); a chunk that does
     * not fit, or belongs to another sample, is refused before a byte is
     * written. Allocates nothing in steady state: the memory view is cached and
     * rebuilt only when `memory.grow()` detaches its buffer.
     */
    writeSampleChunk(inst: LevainInstance, msg: LevainSampleChunkMsg, memory: WebAssembly.Memory | null): void {
        const { loadToken, sampleId, floatOffset, data } = msg;
        if (!memory) {
            throw new Error('Levain sample chunk arrived before the engine memory existed');
        }
        const floats = data.length;
        if (floats === 0 || floats > inst.sample_write_floats(sampleId)) {
            throw new Error('Levain sample chunk does not fit the open sample');
        }
        const address = inst.sample_write_ptr(sampleId);
        if (address === 0) {
            throw new Error('Levain sample chunk does not belong to the open sample');
        }
        // Read after both calls above: neither allocates, but growth anywhere
        // earlier in this message must not leave a stale view behind.
        const buffer = memory.buffer;
        if (this.memoryFloatsBuffer !== buffer || this.memoryFloats === null) {
            this.memoryFloats = new Float32Array(buffer);
            this.memoryFloatsBuffer = buffer;
        }
        this.memoryFloats.set(data, address / Float32Array.BYTES_PER_ELEMENT);
        if (!inst.commit_sample_frames(sampleId, floats)) {
            throw new Error('Levain DSP refused a sample chunk');
        }
        this.port.postMessage({ type: 'sampleChunkWritten', loadToken, sampleId, floatOffset });
    }

    /**
     * Append one chunk of zone-table entries to the reserved tables. The
     * engine's window holds one LUT chunk, so a longer chunk is refused before a
     * word is written, and the engine checks every entry (order, bounds, arena
     * refs, zone ids) before it appends any. Allocates nothing in steady state:
     * the memory view is cached and rebuilt only when `memory.grow()` detaches
     * its buffer.
     */
    writeZoneTableChunk(inst: LevainInstance, msg: LevainZoneTableChunkMsg, memory: WebAssembly.Memory | null): void {
        if (!memory) {
            throw new Error('Levain zone-table chunk arrived before the engine memory existed');
        }
        const words = msg.data.length;
        const table: string = msg.table;
        const wordsPerEntry = table === 'lut' ? 2 : 1;
        if (
            (table !== 'lut' && table !== 'arena') ||
            words === 0 ||
            words % wordsPerEntry !== 0 ||
            words > inst.zone_table_write_words()
        ) {
            throw new Error('Levain zone-table chunk does not fit the write window');
        }
        const address = inst.zone_table_write_ptr();
        // Read after the calls above: neither allocates, but growth anywhere
        // earlier in this message must not leave a stale view behind.
        const buffer = memory.buffer;
        if (this.memoryWordsBuffer !== buffer || this.memoryWords === null) {
            this.memoryWords = new Uint32Array(buffer);
            this.memoryWordsBuffer = buffer;
        }
        this.memoryWords.set(msg.data, address / Uint32Array.BYTES_PER_ELEMENT);
        if (!this.commitZoneTableChunk(inst, msg.table, msg.start, words / wordsPerEntry)) {
            throw new Error('Levain DSP refused a zone-table chunk');
        }
        this.port.postMessage({
            type: 'zoneTableChunkWritten',
            loadToken: msg.loadToken,
            table: msg.table,
            start: msg.start,
        });
    }

    /** Ask the engine to append the `entries` it was just handed in its window to `table`. */
    private commitZoneTableChunk(
        inst: LevainInstance,
        table: 'lut' | 'arena',
        start: number,
        entries: number
    ): boolean {
        if (table === 'lut') {
            return inst.commit_zone_lut_chunk(start, entries);
        }
        return inst.commit_zone_arena_chunk(start, entries);
    }
}
