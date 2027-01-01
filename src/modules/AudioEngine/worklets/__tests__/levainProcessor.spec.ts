import { describe, it, expect, vi, beforeEach } from 'vitest';

import {
    RealFloat32Array,
    installWorkletGlobals,
    makeChannels,
    type GrowableMemory,
    createGrowableMemory,
    resetGrowableMemory,
} from '../../testing/wasmViewGrowthHarness';

import { descriptorChunkFixture } from './levainZoneDescriptorFixture';

// LevainProcessor message handling, pending-message buffering, sampler dispatch,
// loop-mode mapping, queue and process guards. The existing levainProcessorWasmViews
// spec covers only the RT-1/RT-7 WASM-view growth; this spec drives the state machine.

type LevainProcessorLike = {
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: ReturnType<typeof vi.fn> };
    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
};

const { registry } = installWorkletGlobals<LevainProcessorLike>();

const HEAP_BYTES = 64 * 1024;
const OUT_LEFT_PTR = 256;
const OUT_RIGHT_PTR = 4096;
const FRAMES = 128;
const memory: GrowableMemory = createGrowableMemory(HEAP_BYTES);
// Where the mock engine offers chunk storage, clear of its output buffers, and
// how many floats it takes per chunk.
const MOCK_WRITE_BASE = 8192;
const MOCK_WRITE_WINDOW = 3;
// Where the mock engine's zone-table window sits, past the sample window, and
// how many words it holds.
const MOCK_TABLE_BASE = 16_384;
const MOCK_TABLE_WINDOW_WORDS = 8;

const calls: Array<{ method: string; args: unknown[] }> = [];
let engineProcessCalls = 0;
let processShouldThrow = false;
let addSampleShouldThrow = false;
let abortSampleBankShouldThrow = false;
let allNotesOffShouldThrow = false;
let setParamShouldThrow = false;
let zoneMapShouldBuild = true;
let attachShouldFail = false;
// Release steps the mock engine still needs before it reports the retired bank freed.
let retiredBankStepsLeft = 0;
const sharedBanks = new Set<string>();

class LevainInstanceMock {
    note_on(note: number, velocity: number): void {
        calls.push({ method: 'note_on', args: [note, velocity] });
    }
    note_on_with_channel(note: number, velocity: number, _channel: number): void {
        calls.push({ method: 'note_on', args: [note, velocity] });
    }
    note_on_with_channel_and_articulation(
        note: number,
        velocity: number,
        channel: number,
        articulationId: number
    ): void {
        calls.push({
            method: 'note_on_with_channel_and_articulation',
            args: [note, velocity, channel, articulationId],
        });
    }
    note_off(note: number): void {
        calls.push({ method: 'note_off', args: [note] });
    }
    all_notes_off(): void {
        calls.push({ method: 'all_notes_off', args: [] });
        if (allNotesOffShouldThrow) {
            throw new Error('all notes off trapped');
        }
    }
    set_param(name: string, value: number): void {
        if (setParamShouldThrow) {
            throw new Error('parameter trap');
        }
        calls.push({ method: 'set_param', args: [name, value] });
    }
    handle_cc(cc: number, value: number): void {
        calls.push({ method: 'handle_cc', args: [cc, value] });
    }
    // The sample being uploaded in chunks: the mock offers a small window
    // inside its memory, like the engine offers one chunk at most.
    openSample: { id: number; total: number; written: number } | null = null;
    begin_sample(frameCount: number, channels: number, sampleRate: number): number | undefined {
        if (addSampleShouldThrow) {
            // Sample loading is the likeliest place for this device to fail
            // after startup: reserving linear memory for hundreds of MiB for a
            // single instrument, with no dedup between instances.
            throw new Error('memory allocation failed');
        }
        calls.push({ method: 'begin_sample', args: [frameCount, channels, sampleRate] });
        const id = calls.filter((call) => call.method === 'begin_sample').length - 1;
        this.openSample = { id, total: frameCount * channels, written: 0 };
        return id;
    }
    sample_write_floats(sampleId: number): number {
        const open = this.openSample;
        return open?.id === sampleId ? Math.min(open.total - open.written, MOCK_WRITE_WINDOW) : 0;
    }
    sample_write_ptr(sampleId: number): number {
        const open = this.openSample;
        return open?.id === sampleId ? MOCK_WRITE_BASE + open.written * Float32Array.BYTES_PER_ELEMENT : 0;
    }
    commit_sample_frames(sampleId: number, floatCount: number): boolean {
        const open = this.openSample;
        if (open?.id !== sampleId || floatCount > this.sample_write_floats(sampleId)) {
            return false;
        }
        const written = new RealFloat32Array(memory.buffer, this.sample_write_ptr(sampleId), floatCount);
        calls.push({ method: 'commit_sample_frames', args: [sampleId, Array.from(written)] });
        open.written += floatCount;
        return true;
    }
    seal_sample(sampleId: number): boolean {
        const open = this.openSample;
        if (open?.id !== sampleId || open.written !== open.total) {
            return false;
        }
        calls.push({ method: 'seal_sample', args: [sampleId] });
        this.openSample = null;
        return true;
    }
    add_zone(...args: unknown[]): void {
        calls.push({ method: 'add_zone', args });
    }
    add_legato_transition(...args: unknown[]): void {
        calls.push({ method: 'add_legato_transition', args });
    }
    reserve_zone_tables(numArticulations: number, numMics: number, lutEntries: number, arenaEntries: number): boolean {
        calls.push({ method: 'reserve_zone_tables', args: [numArticulations, numMics, lutEntries, arenaEntries] });
        return zoneMapShouldBuild && numArticulations <= 32;
    }
    zone_table_write_words(): number {
        return MOCK_TABLE_WINDOW_WORDS;
    }
    zone_table_write_ptr(): number {
        return MOCK_TABLE_BASE;
    }
    commit_zone_lut_chunk(start: number, entries: number): boolean {
        const words = new Uint32Array(memory.buffer, MOCK_TABLE_BASE, entries * 2);
        calls.push({ method: 'commit_zone_lut_chunk', args: [start, Array.from(words)] });
        return true;
    }
    commit_zone_arena_chunk(start: number, entries: number): boolean {
        const ids = new Uint32Array(memory.buffer, MOCK_TABLE_BASE, entries);
        calls.push({ method: 'commit_zone_arena_chunk', args: [start, Array.from(ids)] });
        return true;
    }
    seal_zone_tables(): boolean {
        calls.push({ method: 'seal_zone_tables', args: [] });
        return true;
    }
    // Whether a bank is staged, which is what the real abort reports retiring.
    bankStaged = false;
    retiredBankPresent = false;
    begin_sample_bank(instrumentId: string): void {
        calls.push({ method: 'begin_sample_bank', args: [instrumentId] });
        this.bankStaged = true;
    }
    attach_sample_bank(bankKey: string): boolean {
        calls.push({ method: 'attach_sample_bank', args: [bankKey] });
        return !attachShouldFail && sharedBanks.has(bankKey);
    }
    publish_sample_bank(bankKey: string): boolean {
        calls.push({ method: 'publish_sample_bank', args: [bankKey] });
        sharedBanks.add(bankKey);
        return true;
    }
    abort_sample_bank(): boolean {
        calls.push({ method: 'abort_sample_bank', args: [] });
        if (abortSampleBankShouldThrow) {
            throw new Error('abort trapped');
        }
        const retired = this.bankStaged;
        this.bankStaged = false;
        this.retiredBankPresent = retired;
        return retired;
    }
    commit_sample_bank(): boolean {
        calls.push({ method: 'commit_sample_bank', args: [] });
        this.bankStaged = false;
        return true;
    }
    release_retired_bank(maxEntries: number): boolean {
        calls.push({ method: 'release_retired_bank', args: [maxEntries] });
        if (retiredBankStepsLeft > 0) {
            retiredBankStepsLeft--;
        }
        if (retiredBankStepsLeft === 0) {
            this.retiredBankPresent = false;
        }
        return retiredBankStepsLeft === 0;
    }
    has_retired_bank(): boolean {
        return this.retiredBankPresent;
    }
    retire_sample_bank(): boolean {
        calls.push({ method: 'retire_sample_bank', args: [] });
        return false;
    }
    free(): void {
        calls.push({ method: 'free', args: [] });
    }
    sample_bank_bytes(): number {
        return 16;
    }
    begin_render_quantum(): boolean {
        return true;
    }
    process_render_span(frames: number): number {
        calls.push({ method: 'render_span', args: [frames] });
        return this.process(frames);
    }
    process(frames: number): number {
        engineProcessCalls++;
        if (processShouldThrow) {
            throw new Error('wasm trap');
        }
        const left = new RealFloat32Array(memory.buffer, OUT_LEFT_PTR, frames);
        const right = new RealFloat32Array(memory.buffer, OUT_RIGHT_PTR, frames);
        for (let i = 0; i < frames; i++) {
            left[i] = 0.1;
            right[i] = 0.2;
        }
        return OUT_LEFT_PTR;
    }
    get_right_ptr(): number {
        return OUT_RIGHT_PTR;
    }
}

vi.mock('../../wasm/daw_dsp.js', () => ({
    initSync: vi.fn(() => ({ memory })),
    LevainInstance: LevainInstanceMock,
}));

const MINIMAL_WASM_MODULE = new WebAssembly.Module(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));

async function loadProcessor(): Promise<LevainProcessorLike> {
    await import('../levainProcessor');
    const Ctor = registry.get('levain-processor');
    if (!Ctor) {
        throw new Error('levain-processor was not registered');
    }
    return new Ctor({ processorOptions: { wasmModule: MINIMAL_WASM_MODULE } });
}

function send(proc: LevainProcessorLike, data: unknown): void {
    proc.port.onmessage?.({ data: descriptorChunkFixture(data) });
}

/** One sample as the loader posts it: a begin, its PCM in a single chunk, and a seal. */
function uploadSample(proc: LevainProcessorLike, loadToken: number, sampleId: number, pcm: number[]): void {
    send(proc, {
        type: 'beginSample',
        loadToken,
        sampleId,
        frameCount: pcm.length,
        channels: 1,
        sampleRate: 48_000,
    });
    send(proc, { type: 'sampleChunk', loadToken, sampleId, floatOffset: 0, data: new Float32Array(pcm) });
    send(proc, { type: 'sealSample', loadToken, sampleId });
}

/** A bank's zone tables as the loader stages them (one tiny chunk each), then the commit trigger. */
function stageAndCommit(proc: LevainProcessorLike, loadToken: number, numArticulations = 1, numMics = 1): void {
    send(proc, { type: 'reserveZoneTables', loadToken, numArticulations, numMics, lutEntries: 1, arenaEntries: 1 });
    send(proc, { type: 'zoneTableChunk', loadToken, table: 'lut', start: 0, data: new Uint32Array([0, 1]) });
    send(proc, { type: 'zoneTableChunk', loadToken, table: 'arena', start: 0, data: new Uint32Array([0]) });
    send(proc, { type: 'sealZoneTables', loadToken });
    send(proc, { type: 'commitSampleBank', loadToken });
}

function method(name: string): { method: string; args: unknown[] } | undefined {
    return [...calls].reverse().find((c) => c.method === name);
}

describe('LevainProcessor message handling', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.clearAllMocks();
        vi.stubGlobal('currentFrame', 0);
        resetGrowableMemory(memory, HEAP_BYTES);
        calls.length = 0;
        engineProcessCalls = 0;
        processShouldThrow = false;
        addSampleShouldThrow = false;
        abortSampleBankShouldThrow = false;
        allNotesOffShouldThrow = false;
        setParamShouldThrow = false;
        zoneMapShouldBuild = true;
        attachShouldFail = false;
        retiredBankStepsLeft = 0;
        sharedBanks.clear();
    });

    it('buffers messages that arrive before init and replays them once ready', async () => {
        const proc = await loadProcessor();
        // Sent before init → buffered in _pendingMessages.
        send(proc, { type: 'noteOn', note: 60, velocity: 90 });
        send(proc, { type: 'cc', cc: 1, value: 64 });
        expect(calls).toEqual([]);

        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });

        // Buffered messages replayed in order during _initWasm.
        expect(calls.map((c) => c.method)).toEqual(['note_on', 'handle_cc']);
        expect(proc.port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'ready' }));
    });

    it('continues buffered replay after a bank-local upload error and remains healthy', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'beginSampleBank', bankKey: 'replay-bank', instrumentId: 'violin', loadToken: 2 });
        send(proc, {
            type: 'beginSample',
            loadToken: 2,
            sampleId: 0,
            frameCount: 1,
            channels: 1,
            sampleRate: 48_000,
        });
        send(proc, { type: 'releaseRetiredBank', loadToken: 2 });
        addSampleShouldThrow = true;

        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });

        expect(proc.port.postMessage.mock.calls.map(([message]) => message)).toEqual([
            { type: 'sampleBankUploadDecision', loadToken: 2, uploadRequired: true },
            { type: 'sampleBankError', loadToken: 2, message: 'memory allocation failed' },
            { type: 'retiredBankReleased', loadToken: 2, done: true },
            { type: 'ready' },
        ]);

        addSampleShouldThrow = false;
        send(proc, { type: 'beginSampleBank', bankKey: 'fresh-bank', instrumentId: 'violin', loadToken: 3 });
        send(proc, { type: 'noteOn', note: 60, velocity: 90 });
        proc.process([], [makeChannels(2, FRAMES)]);

        expect(proc.port.postMessage).toHaveBeenLastCalledWith({
            type: 'sampleBankUploadDecision',
            loadToken: 3,
            uploadRequired: true,
        });
        expect(method('note_on')?.args).toEqual([60, 90]);
        expect(engineProcessCalls).toBe(1);
    });

    it('stops buffered replay on a terminal error and answers later loads with the original error', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'beginSampleBank', bankKey: 'invalid-bank', instrumentId: 'violin', loadToken: 0 });
        send(proc, { type: 'noteOn', note: 60, velocity: 90 });
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });

        const error = {
            type: 'error',
            message: 'Levain sample bank identity and load token must be valid',
        };
        expect(proc.port.postMessage.mock.calls.map(([message]) => message)).toEqual([error]);
        expect(method('note_on')).toBeUndefined();

        send(proc, { type: 'releaseRetiredBank', loadToken: 0 });
        send(proc, { type: 'beginSampleBank', bankKey: 'later-bank', instrumentId: 'violin', loadToken: 1 });
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        proc.process([], [makeChannels(2, FRAMES)]);

        expect(proc.port.postMessage.mock.calls.map(([message]) => message)).toEqual([error, error, error]);
        expect(method('note_on')).toBeUndefined();
        expect(engineProcessCalls).toBe(0);
    });

    it('ignores a second init once ready', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        const ready = proc.port.postMessage.mock.calls.filter((c) => (c[0] as { type: string }).type === 'ready');
        expect(ready).toHaveLength(1);
    });

    it('refuses init after a failed WASM creation without replaying or announcing ready', async () => {
        const { initSync } = await import('../../wasm/daw_dsp.js');
        vi.mocked(initSync).mockImplementationOnce(() => {
            throw new Error('WASM instantiation failed');
        });
        const proc = await loadProcessor();
        send(proc, { type: 'noteOn', note: 60, velocity: 90 });
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(proc, { type: 'noteOn', note: 62, velocity: 90 });
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(proc, { type: 'beginSampleBank', bankKey: 'later-bank', instrumentId: 'violin', loadToken: 1 });
        send(proc, { type: 'releaseRetiredBank', loadToken: 1 });
        proc.process([], [makeChannels(2, FRAMES)]);

        const error = { type: 'error', message: 'WASM instantiation failed' };
        expect(proc.port.postMessage.mock.calls.map(([message]) => message)).toEqual([error, error, error, error]);
        expect(initSync).toHaveBeenCalledTimes(1);
        expect(method('note_on')).toBeUndefined();
        expect(engineProcessCalls).toBe(0);
    });

    it('dispatches immediate noteOn/noteOff and allNotesOff to the instance', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        calls.length = 0;

        send(proc, { type: 'noteOn', note: 64, velocity: 80 });
        send(proc, { type: 'noteOff', note: 64 });
        send(proc, { type: 'allNotesOff' });

        expect(calls.map((c) => c.method)).toEqual(['note_on', 'note_off', 'all_notes_off']);
        expect(method('note_on')!.args).toEqual([64, 80]);
    });

    it('allocates an articulated note with the immutable note articulation', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        calls.length = 0;

        send(proc, { type: 'noteOn', note: 62, velocity: 96, channel: 4, articulationId: 8 });

        expect(method('note_on_with_channel_and_articulation')!.args).toEqual([62, 96, 4, 8]);
        expect(method('note_on')).toBeUndefined();
    });

    it('maps known params through PARAM_MAP and falls back to the raw name', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        calls.length = 0;

        send(proc, { type: 'param', name: 'masterGain', value: 0.8 });
        send(proc, { type: 'param', name: 'unknownX', value: 0.3 });

        const setParams = calls.filter((c) => c.method === 'set_param');
        expect(setParams).toContainEqual({ method: 'set_param', args: ['master_gain', 0.8] });
        expect(setParams).toContainEqual({ method: 'set_param', args: ['unknownX', 0.3] });
    });

    it('forwards cc and bypass messages', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        calls.length = 0;

        send(proc, { type: 'cc', cc: 74, value: 100 });
        send(proc, { type: 'bypass', bypassed: true });

        expect(method('handle_cc')!.args).toEqual([74, 100]);
        // bypass does not call the instance; it flips the _bypassed flag (tested below).
    });

    it('suppresses process() output while bypassed', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init' });
        expect(proc.port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'ready' }));

        // Verify processor is working: with bypass off, process() calls the engine
        // and writes the mock engine's seeded output (0.1 / 0.2).
        const outputWorking = makeChannels(2, FRAMES);
        proc.process([], [outputWorking]);

        expect({
            silent: outputWorking.map((channel) => channel.every((sample) => sample === 0)),
            engineProcessCalls,
        }).toEqual({
            silent: [false, false],
            engineProcessCalls: 1,
        });

        // Verify the seeded values match the mock engine output.
        for (const sample of outputWorking[0]!) {
            expect(sample).toBeCloseTo(0.1, 6);
        }
        for (const sample of outputWorking[1]!) {
            expect(sample).toBeCloseTo(0.2, 6);
        }

        // Now verify bypass silences output and prevents engine calls.
        send(proc, { type: 'bypass', bypassed: true });
        const engineCallsBefore = engineProcessCalls;
        const outputBypassed = makeChannels(2, FRAMES);
        proc.process([], [outputBypassed]);

        // The mock engine renders 0.1 / 0.2 into the output when `process` runs, so
        // a bypassed block that still reaches the engine leaves audible samples.
        // The output stays silent anyway if the return moves after the engine
        // call, which is why the engine's own call count is asserted too.
        expect({
            silent: outputBypassed.map((channel) => channel.every((sample) => sample === 0)),
            engineProcessCalls,
        }).toEqual({ silent: [true, true], engineProcessCalls: engineCallsBefore });
    });

    describe('uploading a sample in chunks', () => {
        async function stagedProcessor(): Promise<LevainProcessorLike> {
            const proc = await loadProcessor();
            send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
            send(proc, { type: 'beginSampleBank', bankKey: 'single-bank', instrumentId: 'violin', loadToken: 1 });
            calls.length = 0;
            return proc;
        }

        function beginMessage(frameCount: number, sampleId = 0): unknown {
            return { type: 'beginSample', loadToken: 1, sampleId, frameCount, channels: 1, sampleRate: 48000 };
        }

        function chunkMessage(pcm: number[], sampleId = 0, floatOffset = 0): unknown {
            return { type: 'sampleChunk', loadToken: 1, sampleId, floatOffset, data: new Float32Array(pcm) };
        }

        function isChunkAnswer(message: unknown): boolean {
            return (message as { type: string }).type === 'sampleChunkWritten';
        }

        function sampleBankErrors(proc: LevainProcessorLike): string[] {
            const posted = proc.port.postMessage.mock.calls.map(
                ([message]) => message as { type: string; message?: string }
            );
            return posted
                .filter((message) => message.type === 'sampleBankError')
                .map((message) => message.message ?? '');
        }

        it('forwards the begin arguments and each chunk of PCM, in order, to the instance', async () => {
            const proc = await stagedProcessor();

            send(proc, beginMessage(4));
            send(proc, chunkMessage([0.25, 0.5, 0.75]));
            send(proc, chunkMessage([1], 0, 3));
            send(proc, { type: 'sealSample', loadToken: 1, sampleId: 0 });

            expect(method('begin_sample')!.args).toEqual([4, 1, 48000]);
            expect(calls.filter((call) => call.method === 'commit_sample_frames').map((call) => call.args)).toEqual([
                [0, [0.25, 0.5, 0.75]],
                [0, [1]],
            ]);
            expect(method('seal_sample')!.args).toEqual([0]);
            expect(sampleBankErrors(proc)).toEqual([]);
            expect(proc.port.postMessage.mock.calls.filter(([message]) => isChunkAnswer(message))).toEqual([
                [{ type: 'sampleChunkWritten', loadToken: 1, sampleId: 0, floatOffset: 0 }],
                [{ type: 'sampleChunkWritten', loadToken: 1, sampleId: 0, floatOffset: 3 }],
            ]);
        });

        it('writes a chunk through the buffer memory.grow() installed after the previous chunk', async () => {
            const proc = await stagedProcessor();
            send(proc, beginMessage(4));
            send(proc, chunkMessage([0.25, 0.5, 0.75]));

            memory.buffer = memory.buffer.transfer(HEAP_BYTES * 2);
            send(proc, chunkMessage([1], 0, 3));
            send(proc, { type: 'sealSample', loadToken: 1, sampleId: 0 });

            expect(sampleBankErrors(proc)).toEqual([]);
            expect(calls.filter((call) => call.method === 'commit_sample_frames').map((call) => call.args[1])).toEqual([
                [0.25, 0.5, 0.75],
                [1],
            ]);
            expect(method('seal_sample')).toBeDefined();
        });

        it('refuses a chunk larger than the window the engine offers, before writing a byte', async () => {
            const proc = await stagedProcessor();
            send(proc, beginMessage(8));
            const before = new RealFloat32Array(memory.buffer, MOCK_WRITE_BASE, 8).slice();

            send(proc, chunkMessage([1, 2, 3, 4]));

            expect(sampleBankErrors(proc)).toEqual(['Levain sample chunk does not fit the open sample']);
            expect(calls.filter((call) => call.method === 'commit_sample_frames')).toHaveLength(0);
            expect(proc.port.postMessage.mock.calls.some(([message]) => isChunkAnswer(message))).toBe(false);
            expect(new RealFloat32Array(memory.buffer, MOCK_WRITE_BASE, 8)).toEqual(before);
        });

        it('refuses a chunk for a sample that is not the open one, before writing a byte', async () => {
            const proc = await stagedProcessor();
            send(proc, beginMessage(8));
            const before = new RealFloat32Array(memory.buffer, MOCK_WRITE_BASE, 8).slice();

            send(proc, chunkMessage([1, 2], 1));

            expect(sampleBankErrors(proc)).toHaveLength(1);
            expect(calls.filter((call) => call.method === 'commit_sample_frames')).toHaveLength(0);
            expect(new RealFloat32Array(memory.buffer, MOCK_WRITE_BASE, 8)).toEqual(before);
        });

        it('refuses a chunk past the sample capacity that the window would otherwise take', async () => {
            const proc = await stagedProcessor();
            send(proc, beginMessage(4));
            send(proc, chunkMessage([1, 2, 3]));

            send(proc, chunkMessage([4, 5], 0, 3));

            expect(sampleBankErrors(proc)).toEqual(['Levain sample chunk does not fit the open sample']);
            expect(calls.filter((call) => call.method === 'commit_sample_frames')).toHaveLength(1);
        });

        it('rejects the load when a sample is sealed before all of its PCM arrived', async () => {
            const proc = await stagedProcessor();
            send(proc, beginMessage(4));
            send(proc, chunkMessage([1, 2, 3]));

            send(proc, { type: 'sealSample', loadToken: 1, sampleId: 0 });

            expect(sampleBankErrors(proc)).toEqual(['Levain DSP could not seal a sample whose PCM is incomplete']);
            expect(method('seal_sample')).toBeUndefined();
            stageAndCommit(proc, 1);
            expect(method('commit_sample_bank')).toBeUndefined();
        });

        it('rejects the load when the engine hands back another id than the loader announced', async () => {
            const proc = await stagedProcessor();

            send(proc, beginMessage(4, 5));

            expect(sampleBankErrors(proc)).toEqual(['Levain DSP rejected sample-bank mutation or sample ordering']);
        });
    });

    it('reuses one compiled WASM module and uploads one PCM bank for two Levain processors', async () => {
        const owner = await loadProcessor();
        const follower = await loadProcessor();
        send(owner, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(follower, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        const wasmModule = await import('../../wasm/daw_dsp.js');
        expect(wasmModule.initSync).toHaveBeenCalledTimes(2);
        calls.length = 0;

        send(owner, { type: 'beginSampleBank', bankKey: 'shared-bank', instrumentId: 'violin', loadToken: 1 });
        send(follower, { type: 'beginSampleBank', bankKey: 'shared-bank', instrumentId: 'violin', loadToken: 2 });
        expect(owner.port.postMessage).toHaveBeenCalledWith({
            type: 'sampleBankUploadDecision',
            loadToken: 1,
            uploadRequired: true,
        });
        expect(follower.port.postMessage).toHaveBeenCalledWith({
            type: 'sampleBankUploadDecision',
            loadToken: 2,
            uploadRequired: false,
            ownerLoadToken: 1,
        });
        uploadSample(owner, 1, 0, [0.1]);
        uploadSample(follower, 2, 0, [0.1]);
        stageAndCommit(follower, 2);
        stageAndCommit(owner, 1);

        expect(calls.filter((call) => call.method === 'begin_sample')).toHaveLength(1);
        expect(calls.filter((call) => call.method === 'commit_sample_frames')).toHaveLength(1);
        expect(calls.filter((call) => call.method === 'seal_sample')).toHaveLength(1);
        expect(calls.filter((call) => call.method === 'publish_sample_bank')).toHaveLength(1);
        expect(calls.filter((call) => call.method === 'seal_zone_tables')).toHaveLength(2);
        expect(calls.filter((call) => call.method === 'attach_sample_bank')).toHaveLength(2);
        expect(owner.port.postMessage).toHaveBeenCalledWith({ type: 'sampleBankLoaded', loadToken: 1 });
        expect(follower.port.postMessage).toHaveBeenCalledWith({ type: 'sampleBankLoaded', loadToken: 2 });
    });

    it('attaches a later processor to a published PCM bank without another upload', async () => {
        const owner = await loadProcessor();
        send(owner, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(owner, { type: 'beginSampleBank', bankKey: 'cached-bank', instrumentId: 'violin', loadToken: 1 });
        uploadSample(owner, 1, 0, [0.1]);
        stageAndCommit(owner, 1);

        const cached = await loadProcessor();
        send(cached, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        calls.length = 0;
        send(cached, { type: 'beginSampleBank', bankKey: 'cached-bank', instrumentId: 'violin', loadToken: 2 });
        expect(cached.port.postMessage).toHaveBeenCalledWith({
            type: 'sampleBankUploadDecision',
            loadToken: 2,
            uploadRequired: false,
        });
        uploadSample(cached, 2, 0, [0.1]);
        stageAndCommit(cached, 2);

        expect(calls.filter((call) => call.method === 'attach_sample_bank')).toHaveLength(1);
        for (const upload of ['begin_sample', 'commit_sample_frames', 'seal_sample']) {
            expect(calls.filter((call) => call.method === upload)).toHaveLength(0);
        }
        expect(calls.filter((call) => call.method === 'publish_sample_bank')).toHaveLength(0);
        expect(calls.filter((call) => call.method === 'seal_zone_tables')).toHaveLength(1);
        expect(cached.port.postMessage).toHaveBeenCalledWith({ type: 'sampleBankLoaded', loadToken: 2 });
    });

    it('names only the current in-flight owner after the prior owner leaves', async () => {
        const first = await loadProcessor();
        const next = await loadProcessor();
        const follower = await loadProcessor();
        for (const processor of [first, next, follower]) {
            send(processor, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        }
        send(first, { type: 'beginSampleBank', bankKey: 'replacement-bank', instrumentId: 'violin', loadToken: 51 });
        send(first, { type: 'abortSampleBank', loadToken: 51 });
        send(next, { type: 'beginSampleBank', bankKey: 'replacement-bank', instrumentId: 'violin', loadToken: 52 });
        send(follower, { type: 'beginSampleBank', bankKey: 'replacement-bank', instrumentId: 'violin', loadToken: 53 });
        expect(follower.port.postMessage).toHaveBeenCalledWith({
            type: 'sampleBankUploadDecision',
            loadToken: 53,
            uploadRequired: false,
            ownerLoadToken: 52,
        });
        send(next, { type: 'abortSampleBank', loadToken: 52 });
    });

    it('rejects owner and follower loads when an upload fails and permits a clean same-key retry', async () => {
        const owner = await loadProcessor();
        const follower = await loadProcessor();
        send(owner, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(follower, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(owner, { type: 'beginSampleBank', bankKey: 'retry-bank', instrumentId: 'violin', loadToken: 1 });
        send(follower, { type: 'beginSampleBank', bankKey: 'retry-bank', instrumentId: 'violin', loadToken: 2 });
        addSampleShouldThrow = true;

        uploadSample(owner, 1, 0, [0.1]);

        expect(owner.port.postMessage).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'sampleBankError', message: 'memory allocation failed' })
        );
        expect(owner.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ ownerEnded: true }));
        expect(follower.port.postMessage).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'sampleBankError', message: 'memory allocation failed', ownerEnded: true })
        );

        addSampleShouldThrow = false;
        calls.length = 0;
        send(follower, { type: 'beginSampleBank', bankKey: 'retry-bank', instrumentId: 'violin', loadToken: 3 });
        uploadSample(follower, 3, 0, [0.2]);
        stageAndCommit(follower, 3);

        expect(calls.filter((call) => call.method === 'begin_sample')).toHaveLength(1);
        expect(calls.filter((call) => call.method === 'publish_sample_bank')).toHaveLength(1);
    });

    it('ignores stale tail messages after a rejected load and accepts a fresh attempt', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(proc, { type: 'beginSampleBank', bankKey: 'stale-tail-bank', instrumentId: 'violin', loadToken: 1 });
        addSampleShouldThrow = true;
        uploadSample(proc, 1, 0, [0.1]);

        addSampleShouldThrow = false;
        calls.length = 0;
        uploadSample(proc, 1, 1, [0.2]);
        send(proc, {
            type: 'addZone',
            loadToken: 1,
            zoneId: 0,
            sampleId: 0,
            articulationId: 0,
            rootNote: 60,
            loKey: 0,
            hiKey: 127,
            loVel: 0,
            hiVel: 127,
            rrPos: 0,
            rrLen: 1,
            micId: 0,
            loopStart: 0,
            loopEnd: 1,
            loopCrossfade: 0,
            gainDb: 0,
            attack: 0,
            decay: 0,
            sustain: 1,
            release: 0.1,
        });
        send(proc, {
            type: 'reserveZoneTables',
            loadToken: 1,
            numArticulations: 1,
            numMics: 1,
            lutEntries: 1,
            arenaEntries: 1,
        });
        send(proc, { type: 'zoneTableChunk', loadToken: 1, table: 'lut', start: 0, data: new Uint32Array([0, 1]) });
        send(proc, { type: 'zoneTableChunk', loadToken: 1, table: 'arena', start: 0, data: new Uint32Array([0]) });
        stageAndCommit(proc, 1);

        for (const upload of ['begin_sample', 'commit_sample_frames', 'seal_sample']) {
            expect(calls.filter((call) => call.method === upload)).toHaveLength(0);
        }
        expect(calls.filter((call) => call.method === 'add_zone')).toHaveLength(0);
        for (const zoneTableCall of [
            'reserve_zone_tables',
            'commit_zone_lut_chunk',
            'commit_zone_arena_chunk',
            'seal_zone_tables',
        ]) {
            expect(calls.filter((call) => call.method === zoneTableCall)).toHaveLength(0);
        }

        send(proc, { type: 'beginSampleBank', bankKey: 'stale-tail-bank', instrumentId: 'violin', loadToken: 2 });
        uploadSample(proc, 2, 0, [0.3]);
        stageAndCommit(proc, 2);

        expect(calls.filter((call) => call.method === 'begin_sample')).toHaveLength(1);
        expect(calls.filter((call) => call.method === 'publish_sample_bank')).toHaveLength(1);
    });

    it('releases followers and permits retry when an owner faults during process', async () => {
        const owner = await loadProcessor();
        const follower = await loadProcessor();
        send(owner, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(follower, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(owner, {
            type: 'beginSampleBank',
            bankKey: 'process-fault-bank',
            instrumentId: 'violin',
            loadToken: 1,
        });
        send(follower, {
            type: 'beginSampleBank',
            bankKey: 'process-fault-bank',
            instrumentId: 'violin',
            loadToken: 2,
        });
        processShouldThrow = true;
        abortSampleBankShouldThrow = true;

        owner.process([], [makeChannels(2, FRAMES)]);

        expect(owner.port.postMessage).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'error', message: 'wasm trap' })
        );
        expect(follower.port.postMessage).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'sampleBankError', message: 'wasm trap' })
        );

        processShouldThrow = false;
        abortSampleBankShouldThrow = false;
        calls.length = 0;
        const retry = await loadProcessor();
        send(retry, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(retry, {
            type: 'beginSampleBank',
            bankKey: 'process-fault-bank',
            instrumentId: 'violin',
            loadToken: 3,
        });
        uploadSample(retry, 3, 0, [0.2]);
        stageAndCommit(retry, 3);

        expect(calls.filter((call) => call.method === 'begin_sample')).toHaveLength(1);
        expect(calls.filter((call) => call.method === 'publish_sample_bank')).toHaveLength(1);
    });

    it('acknowledges disposal, releases followers, and stops rendering', async () => {
        const owner = await loadProcessor();
        const follower = await loadProcessor();
        send(owner, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(follower, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(owner, { type: 'beginSampleBank', bankKey: 'disposed-bank', instrumentId: 'violin', loadToken: 1 });
        send(follower, { type: 'beginSampleBank', bankKey: 'disposed-bank', instrumentId: 'violin', loadToken: 2 });

        send(owner, { type: 'dispose' });

        expect(owner.port.postMessage).toHaveBeenCalledWith({ type: 'disposed' });
        expect(follower.port.postMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'sampleBankError',
                message: 'Levain processor was disposed during sample loading',
                ownerEnded: true,
            })
        );
        expect(owner.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'sampleBankError' }));
        expect(owner.process([], [makeChannels(2, FRAMES)])).toBe(false);

        calls.length = 0;
        const retry = await loadProcessor();
        send(retry, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(retry, { type: 'beginSampleBank', bankKey: 'disposed-bank', instrumentId: 'violin', loadToken: 3 });
        uploadSample(retry, 3, 0, [0.3]);
        stageAndCommit(retry, 3);

        expect(calls.filter((call) => call.method === 'begin_sample')).toHaveLength(1);
        expect(calls.filter((call) => call.method === 'publish_sample_bank')).toHaveLength(1);
    });

    it('always acknowledges disposal even when best-effort WASM cleanup traps', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(proc, { type: 'beginSampleBank', bankKey: 'trapped-dispose-bank', instrumentId: 'violin', loadToken: 1 });
        abortSampleBankShouldThrow = true;
        allNotesOffShouldThrow = true;

        send(proc, { type: 'dispose' });

        expect(proc.port.postMessage).toHaveBeenCalledWith({ type: 'disposed' });
        expect(proc.process([], [makeChannels(2, FRAMES)])).toBe(false);
    });

    it('acknowledges disposal before initialization and ignores a later init', async () => {
        const proc = await loadProcessor();

        send(proc, { type: 'dispose' });
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });

        expect(proc.port.postMessage).toHaveBeenCalledWith({ type: 'disposed' });
        expect(proc.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'ready' }));
        expect(proc.process([], [makeChannels(2, FRAMES)])).toBe(false);
    });

    it('answers repeated disposal while one bank is drained in paced steps', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(proc, { type: 'beginSampleBank', bankKey: 'retiring-bank', instrumentId: 'violin', loadToken: 1 });
        proc.port.postMessage.mockClear();
        retiredBankStepsLeft = 2;

        send(proc, { type: 'dispose' });
        send(proc, { type: 'dispose' });
        send(proc, { type: 'beginSampleBank', bankKey: 'ended-bank', instrumentId: 'violin', loadToken: 1 });
        send(proc, { type: 'releaseDisposedBanks' });
        send(proc, { type: 'releaseDisposedBanks' });
        send(proc, { type: 'releaseDisposedBanks' });
        send(proc, { type: 'releaseDisposedBanks' });

        expect(proc.port.postMessage.mock.calls.map(([message]) => message)).toEqual([
            { type: 'disposed' },
            { type: 'disposed' },
            { type: 'disposedBanksReleased', done: false },
            { type: 'disposedBanksReleased', done: false },
            { type: 'disposedBanksReleased', done: true },
            { type: 'disposedBanksReleased', done: true },
        ]);
        expect(calls.filter(({ method }) => method === 'release_retired_bank')).toHaveLength(2);
        expect(calls.filter(({ method }) => method === 'free')).toHaveLength(1);
        expect(proc.process([], [makeChannels(2, FRAMES)])).toBe(false);
    });

    it('maps addZone loop modes forward→1, pingpong→2, other/absent→0', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(proc, { type: 'beginSampleBank', bankKey: 'zone-mode-bank', instrumentId: 'violin', loadToken: 1 });
        calls.length = 0;

        const baseZone = {
            type: 'addZone',
            loadToken: 1,
            zoneId: 0,
            sampleId: 2,
            articulationId: 0,
            rootNote: 60,
            loKey: 0,
            hiKey: 127,
            loVel: 0,
            hiVel: 127,
            rrPos: 0,
            rrLen: 1,
            micId: 0,
            loopStart: 0,
            loopEnd: 0,
            loopCrossfade: 0,
            gainDb: 0,
            attack: 0,
            decay: 0,
            sustain: 1,
            release: 0.1,
        };

        send(proc, { ...baseZone, isRelease: true, loopMode: 'forward' });
        send(proc, { ...baseZone, zoneId: 1, loopMode: 'pingpong' });
        send(proc, { ...baseZone, zoneId: 2, loopMode: 'something' });
        send(proc, { ...baseZone, zoneId: 3 }); // no loopMode

        const zones = calls.filter((c) => c.method === 'add_zone');
        // add_zone(zoneId, sampleId, articulationId, rootNote, tuneCents[4], loKey,
        //          hiKey, loVel, hiVel, rrPos, rrLen, micId, isRelease[12],
        //          loopMode[13], ...)
        expect(zones[0]!.args[12]).toBe(true); // isRelease
        expect(zones[0]!.args[13]).toBe(1); // forward
        expect(zones[1]!.args[13]).toBe(2); // pingpong
        expect(zones[2]!.args[13]).toBe(0); // unknown → 0
        expect(zones[3]!.args[13]).toBe(0); // absent → 0
        expect(zones[3]!.args[12]).toBe(false); // isRelease default false
    });

    it('forwards a zone tuning to the DSP and defaults it to zero', async () => {
        // `SampleRef::tune_cents` is the only thing that detunes a zone against
        // its root, and it used to be hardcoded to 0 inside the wasm binding:
        // an authored tuning could not reach the engine at all. The message
        // field is optional because no manifest authors one yet, so both the
        // supplied and the omitted case are pinned here — dropping the
        // argument again would shift every parameter after it, which the
        // positional assertions above would also catch.
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(proc, { type: 'beginSampleBank', bankKey: 'zone-tune-bank', instrumentId: 'violin', loadToken: 1 });
        calls.length = 0;

        const baseZone = {
            type: 'addZone',
            loadToken: 1,
            zoneId: 0,
            sampleId: 2,
            articulationId: 0,
            rootNote: 60,
            loKey: 0,
            hiKey: 127,
            loVel: 0,
            hiVel: 127,
            rrPos: 0,
            rrLen: 1,
            micId: 0,
            loopStart: 0,
            loopEnd: 0,
            loopCrossfade: 0,
            gainDb: 0,
            attack: 0,
            decay: 0,
            sustain: 1,
            release: 0.1,
        };

        send(proc, { ...baseZone, tuneCents: -37 });
        send(proc, { ...baseZone, zoneId: 1 });

        const zones = calls.filter((c) => c.method === 'add_zone');
        expect(zones[0]!.args[4]).toBe(-37);
        expect(zones[1]!.args[4]).toBe(0);
    });

    it('registers legato transitions with the DSP enum ordering and drops ones from a stale load', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(proc, { type: 'beginSampleBank', bankKey: 'legato-bank', instrumentId: 'violin', loadToken: 1 });
        calls.length = 0;

        const base = {
            type: 'addLegatoTransition',
            loadToken: 1,
            sampleId: 7,
            interval: -3,
            crossfadeOutMs: 80,
        };
        send(proc, { ...base, transitionType: 'slurred', dynamic: 'pp' });
        send(proc, { ...base, transitionType: 'portamento', dynamic: 'ff', micId: 1 });
        send(proc, { ...base, transitionType: 'slurred', dynamic: 'mf', crossfadeOutMs: 0 });
        // A transition left over from a superseded load must not reach the
        // sounding bank's transition store.
        send(proc, { ...base, loadToken: 99, transitionType: 'portamento', dynamic: 'f' });

        const registered = calls.filter((call) => call.method === 'add_legato_transition');
        expect(registered).toHaveLength(3);
        // add_legato_transition(interval, transitionType, dynamic, sampleId,
        //                       crossfadeOutMs, micId)
        expect(registered[0]!.args).toEqual([-3, 0, 0, 7, 80, undefined]);
        expect(registered[1]!.args).toEqual([-3, 1, 5, 7, 80, 1]);
        // 0 is "unauthored" — it reaches the DSP as 0 and the adaptive default
        // applies there, rather than being dropped on this side.
        expect(registered[2]!.args).toEqual([-3, 0, 3, 7, 0, undefined]);
    });

    it('stages zone tables into the engine in order and commits only after the seal, building nothing', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(proc, { type: 'beginSampleBank', bankKey: 'forward-build-bank', instrumentId: 'violin', loadToken: 1 });
        calls.length = 0;

        send(proc, {
            type: 'reserveZoneTables',
            loadToken: 1,
            numArticulations: 4,
            numMics: 3,
            lutEntries: 3,
            arenaEntries: 2,
        });
        send(proc, {
            type: 'zoneTableChunk',
            loadToken: 1,
            table: 'lut',
            start: 0,
            data: new Uint32Array([0, 1, 1, 1]),
        });
        send(proc, { type: 'zoneTableChunk', loadToken: 1, table: 'lut', start: 2, data: new Uint32Array([0, 0]) });
        send(proc, { type: 'zoneTableChunk', loadToken: 1, table: 'arena', start: 0, data: new Uint32Array([7, 9]) });
        send(proc, { type: 'sealZoneTables', loadToken: 1 });
        send(proc, { type: 'commitSampleBank', loadToken: 1 });

        expect(calls.map((call) => [call.method, call.args])).toEqual([
            ['reserve_zone_tables', [4, 3, 3, 2]],
            ['commit_zone_lut_chunk', [0, [0, 1, 1, 1]]],
            ['commit_zone_lut_chunk', [2, [0, 0]]],
            ['commit_zone_arena_chunk', [0, [7, 9]]],
            ['seal_zone_tables', []],
            ['publish_sample_bank', ['forward-build-bank']],
            ['commit_sample_bank', []],
        ]);
        const answers = proc.port.postMessage.mock.calls.map(([message]) => message as { type?: string });
        expect(answers.filter((message) => message.type === 'zoneTableChunkWritten')).toEqual([
            { type: 'zoneTableChunkWritten', loadToken: 1, table: 'lut', start: 0 },
            { type: 'zoneTableChunkWritten', loadToken: 1, table: 'lut', start: 2 },
            { type: 'zoneTableChunkWritten', loadToken: 1, table: 'arena', start: 0 },
        ]);
    });

    it('refuses a zone-table chunk longer than the engine window before writing a word', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(proc, { type: 'beginSampleBank', bankKey: 'long-chunk-bank', instrumentId: 'violin', loadToken: 1 });
        calls.length = 0;
        send(proc, {
            type: 'reserveZoneTables',
            loadToken: 1,
            numArticulations: 1,
            numMics: 1,
            lutEntries: 8,
            arenaEntries: 0,
        });

        send(proc, {
            type: 'zoneTableChunk',
            loadToken: 1,
            table: 'lut',
            start: 0,
            data: new Uint32Array(MOCK_TABLE_WINDOW_WORDS + 2),
        });

        expect(proc.port.postMessage).toHaveBeenCalledWith({
            type: 'sampleBankError',
            loadToken: 1,
            message: 'Levain zone-table chunk does not fit the write window',
        });
        expect(calls.some((call) => call.method === 'commit_zone_lut_chunk')).toBe(false);
    });

    it('holds a follower commit until the owner publishes, after staging its own tables', async () => {
        const owner = await loadProcessor();
        const follower = await loadProcessor();
        send(owner, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(follower, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(owner, { type: 'beginSampleBank', bankKey: 'held-bank', instrumentId: 'violin', loadToken: 1 });
        send(follower, { type: 'beginSampleBank', bankKey: 'held-bank', instrumentId: 'violin', loadToken: 2 });
        uploadSample(owner, 1, 0, [0.1]);
        calls.length = 0;

        stageAndCommit(follower, 2);
        expect(calls.map((call) => call.method)).toEqual([
            'reserve_zone_tables',
            'commit_zone_lut_chunk',
            'commit_zone_arena_chunk',
            'seal_zone_tables',
        ]);
        expect(follower.port.postMessage).not.toHaveBeenCalledWith({ type: 'sampleBankLoaded', loadToken: 2 });

        stageAndCommit(owner, 1);
        expect(follower.port.postMessage).toHaveBeenCalledWith({ type: 'sampleBankLoaded', loadToken: 2 });
        expect(calls.filter((call) => call.method === 'commit_sample_bank')).toHaveLength(2);
    });

    describe('freeing the bank a commit displaced', () => {
        function releaseReplies(proc: LevainProcessorLike): unknown[] {
            return proc.port.postMessage.mock.calls
                .map((call) => call[0] as { type?: string })
                .filter((message) => message.type === 'retiredBankReleased');
        }

        async function commitBank(loadToken: number): Promise<LevainProcessorLike> {
            const proc = await loadProcessor();
            send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
            send(proc, {
                type: 'beginSampleBank',
                bankKey: `release-bank-${loadToken}`,
                instrumentId: 'violin',
                loadToken,
            });
            stageAndCommit(proc, loadToken);
            return proc;
        }

        it('commits without freeing anything: neither the commit message nor process() releases the bank', async () => {
            const proc = await commitBank(1);
            const output = makeChannels(2, FRAMES);

            proc.process([], [output]);

            const order = calls.map((call) => call.method);
            expect(order).toContain('commit_sample_bank');
            expect(order).not.toContain('release_retired_bank');
            expect(order.indexOf('seal_zone_tables')).toBeLessThan(order.indexOf('commit_sample_bank'));
            expect(proc.port.postMessage).toHaveBeenCalledWith({ type: 'sampleBankLoaded', loadToken: 1 });
        });

        it('frees one bounded step per releaseRetiredBank message and reports when none is left', async () => {
            const proc = await commitBank(1);
            retiredBankStepsLeft = 3;

            send(proc, { type: 'releaseRetiredBank', loadToken: 1 });
            send(proc, { type: 'releaseRetiredBank', loadToken: 1 });
            send(proc, { type: 'releaseRetiredBank', loadToken: 1 });

            const releases = calls.filter((call) => call.method === 'release_retired_bank');
            expect(releases).toHaveLength(3);
            expect(releases.every((call) => (call.args[0] as number) > 0 && (call.args[0] as number) <= 1024)).toBe(
                true
            );
            expect(releaseReplies(proc)).toEqual([
                { type: 'retiredBankReleased', loadToken: 1, done: false },
                { type: 'retiredBankReleased', loadToken: 1, done: false },
                { type: 'retiredBankReleased', loadToken: 1, done: true },
            ]);

            send(proc, { type: 'releaseRetiredBank', loadToken: 1 });
            expect(calls.filter((call) => call.method === 'release_retired_bank')).toHaveLength(3);
            expect(releaseReplies(proc).at(-1)).toEqual({ type: 'retiredBankReleased', loadToken: 1, done: true });
        });

        it('ignores a release for a load whose displaced bank is gone or was replaced', async () => {
            const proc = await commitBank(1);
            send(proc, { type: 'beginSampleBank', bankKey: 'release-bank-2', instrumentId: 'violin', loadToken: 2 });
            stageAndCommit(proc, 2);
            // Load 2 committed, so its own retired bank is the one waiting and
            // load 1's request is stale rather than merely unmatched.
            expect(proc.port.postMessage).toHaveBeenCalledWith({ type: 'sampleBankLoaded', loadToken: 2 });
            calls.length = 0;

            send(proc, { type: 'releaseRetiredBank', loadToken: 1 });

            expect(calls.some((call) => call.method === 'release_retired_bank')).toBe(false);
            expect(releaseReplies(proc).at(-1)).toEqual({ type: 'retiredBankReleased', loadToken: 1, done: true });

            send(proc, { type: 'beginSampleBank', bankKey: 'release-bank-3', instrumentId: 'violin', loadToken: 3 });
            send(proc, { type: 'releaseRetiredBank', loadToken: 2 });
            expect(calls.some((call) => call.method === 'release_retired_bank')).toBe(false);
        });
    });

    describe('freeing the bank an abort retired', () => {
        function releaseReplies(proc: LevainProcessorLike): unknown[] {
            return proc.port.postMessage.mock.calls
                .map((call) => call[0] as { type?: string })
                .filter((message) => message.type === 'retiredBankReleased');
        }

        function releaseCalls(): number {
            return calls.filter((call) => call.method === 'release_retired_bank').length;
        }

        async function readyProcessor(): Promise<LevainProcessorLike> {
            const proc = await loadProcessor();
            send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
            return proc;
        }

        function begin(proc: LevainProcessorLike, bankKey: string, loadToken: number): void {
            send(proc, { type: 'beginSampleBank', bankKey, instrumentId: 'violin', loadToken });
        }

        it('frees an explicitly aborted bank one bounded step per release message', async () => {
            const proc = await readyProcessor();
            begin(proc, 'abort-release-bank', 1);
            send(proc, { type: 'abortSampleBank', loadToken: 1 });
            expect(releaseCalls()).toBe(0);
            retiredBankStepsLeft = 2;

            send(proc, { type: 'releaseRetiredBank', loadToken: 1 });
            send(proc, { type: 'releaseRetiredBank', loadToken: 1 });

            expect(releaseCalls()).toBe(2);
            expect(releaseReplies(proc)).toEqual([
                { type: 'retiredBankReleased', loadToken: 1, done: false },
                { type: 'retiredBankReleased', loadToken: 1, done: true },
            ]);
        });

        it('frees the bank of a load whose commit failed', async () => {
            const proc = await readyProcessor();
            begin(proc, 'failed-commit-bank', 1);
            zoneMapShouldBuild = false;
            stageAndCommit(proc, 1, 33, 1);
            expect(proc.port.postMessage).toHaveBeenCalledWith(
                expect.objectContaining({ type: 'sampleBankError', loadToken: 1 })
            );

            send(proc, { type: 'releaseRetiredBank', loadToken: 1 });

            expect(releaseCalls()).toBe(1);
            expect(releaseReplies(proc)).toEqual([{ type: 'retiredBankReleased', loadToken: 1, done: true }]);
        });

        it('frees the owner and the follower banks on their own processors when the owner aborts', async () => {
            const owner = await readyProcessor();
            const follower = await readyProcessor();
            begin(owner, 'owner-abort-bank', 1);
            begin(follower, 'owner-abort-bank', 2);

            send(owner, { type: 'abortSampleBank', loadToken: 1 });
            expect(follower.port.postMessage).toHaveBeenCalledWith(
                expect.objectContaining({ type: 'sampleBankError', loadToken: 2 })
            );

            send(follower, { type: 'releaseRetiredBank', loadToken: 2 });
            expect(releaseCalls()).toBe(1);
            send(owner, { type: 'releaseRetiredBank', loadToken: 1 });
            expect(releaseCalls()).toBe(2);
            expect(releaseReplies(follower)).toEqual([{ type: 'retiredBankReleased', loadToken: 2, done: true }]);
            expect(releaseReplies(owner)).toEqual([{ type: 'retiredBankReleased', loadToken: 1, done: true }]);
        });

        it('frees the bank of a follower rejected because the published bank would not attach', async () => {
            const owner = await readyProcessor();
            const follower = await readyProcessor();
            begin(owner, 'attach-fails-bank', 1);
            begin(follower, 'attach-fails-bank', 2);
            attachShouldFail = true;
            stageAndCommit(owner, 1);
            expect(follower.port.postMessage).toHaveBeenCalledWith(
                expect.objectContaining({ type: 'sampleBankError', loadToken: 2 })
            );
            expect(follower.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ ownerEnded: true }));
            expect(owner.port.postMessage).toHaveBeenCalledWith({ type: 'sampleBankLoaded', loadToken: 1 });

            send(follower, { type: 'releaseRetiredBank', loadToken: 2 });

            expect(releaseCalls()).toBe(1);
            expect(releaseReplies(follower)).toEqual([{ type: 'retiredBankReleased', loadToken: 2, done: true }]);
        });

        it('leaves a release for the load a begin superseded as a no-op that reports done', async () => {
            const proc = await readyProcessor();
            begin(proc, 'superseded-bank', 1);
            begin(proc, 'superseding-bank', 2);

            send(proc, { type: 'releaseRetiredBank', loadToken: 1 });

            expect(releaseCalls()).toBe(0);
            expect(releaseReplies(proc)).toEqual([{ type: 'retiredBankReleased', loadToken: 1, done: true }]);
        });
    });

    it('rejects zone tables the DSP refuses to reserve instead of reporting a hydrated instrument', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(proc, { type: 'beginSampleBank', bankKey: 'invalid-build-bank', instrumentId: 'violin', loadToken: 1 });
        zoneMapShouldBuild = false;

        stageAndCommit(proc, 1, 33, 1);

        expect(proc.port.postMessage).toHaveBeenCalledWith({
            type: 'sampleBankError',
            loadToken: 1,
            message: 'Levain DSP refused the zone-table reservation',
        });
        expect(calls.some((call) => call.method === 'abort_sample_bank')).toBe(true);
    });

    it('aborts only the sample-bank transaction carrying the active load token', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        send(proc, { type: 'beginSampleBank', bankKey: 'abort-bank', instrumentId: 'violin', loadToken: 7 });
        calls.length = 0;

        send(proc, { type: 'abortSampleBank', loadToken: 6 });
        expect(calls.some((call) => call.method === 'abort_sample_bank')).toBe(false);

        send(proc, { type: 'abortSampleBank', loadToken: 7 });
        expect(calls.some((call) => call.method === 'abort_sample_bank')).toBe(true);
        expect(proc.port.postMessage).toHaveBeenCalledWith({
            type: 'sampleBankError',
            loadToken: 7,
            message: 'Levain sample bank load was aborted',
        });
    });

    it('renders scheduled events in the corrected half-open window when the raw frame repeats', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        calls.length = 0;

        send(proc, { type: 'noteOn', note: 60, velocity: 90, sampleFrame: 64 });
        send(proc, { type: 'noteOff', note: 60, sampleFrame: 200 });
        send(proc, { type: 'noteOn', note: 62, velocity: 80, sampleFrame: 256 });
        expect(calls).toEqual([]);

        proc.process([], [makeChannels(2, FRAMES)]);
        expect(calls).toEqual([
            { method: 'render_span', args: [64] },
            { method: 'note_on', args: [60, 90] },
            { method: 'render_span', args: [64] },
        ]);
        calls.length = 0;

        // The raw frame is still 0, but this call renders [128, 256).
        proc.process([], [makeChannels(2, FRAMES)]);
        expect(calls).toEqual([
            { method: 'render_span', args: [72] },
            { method: 'note_off', args: [60] },
            { method: 'render_span', args: [56] },
        ]);
        calls.length = 0;

        // The raw frame has not caught up. Frame 255 is already past and
        // dispatches immediately; frame 256 stays behind the queued note-on.
        send(proc, { type: 'noteOff', note: 60, sampleFrame: 255 });
        send(proc, { type: 'noteOff', note: 62, sampleFrame: 256 });
        expect(calls).toEqual([{ method: 'note_off', args: [60] }]);
        vi.stubGlobal('currentFrame', 256);
        proc.process([], [makeChannels(2, FRAMES)]);
        expect(calls).toEqual([
            { method: 'note_off', args: [60] },
            { method: 'note_on', args: [62, 80] },
            { method: 'note_off', args: [62] },
        ]);
    });

    it('voices a note landing on a block boundary in that block, not the one before it', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init' });
        calls.length = 0;

        // Block 1 renders frames [0, 127]; block 2 renders [128, 255].
        // The noteOn @127 is the last frame of block 1; the noteOff @128 is the
        // FIRST frame of block 2 and must not fire until block 2.
        send(proc, { type: 'noteOn', note: 60, velocity: 90, sampleFrame: 127 });
        send(proc, { type: 'noteOff', note: 60, sampleFrame: 128 });

        vi.stubGlobal('currentFrame', 0);
        proc.process([], [makeChannels(2, FRAMES)]);
        expect(calls.map((c) => c.method)).toEqual(['render_span', 'note_on', 'render_span']);

        vi.stubGlobal('currentFrame', 128);
        proc.process([], [makeChannels(2, FRAMES)]);
        expect(calls.map((c) => c.method)).toEqual(['render_span', 'note_on', 'render_span', 'note_off']);

        vi.stubGlobal('currentFrame', 0);
    });

    it('places a controller at its frame in order with the notes around it', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        calls.length = 0;

        // currentFrame is 0, so every frame below is inside the first block. The
        // controller at frame 5 is posted after the note-off at frame 10 and has
        // to drain ahead of it; the two frame-5 messages and the note between
        // them keep the order they arrived in.
        send(proc, { type: 'noteOff', note: 60, sampleFrame: 10 });
        send(proc, { type: 'cc', cc: 64, value: 0, sampleFrame: 5 });
        send(proc, { type: 'noteOn', note: 62, velocity: 90, sampleFrame: 5 });
        send(proc, { type: 'cc', cc: 66, value: 127, sampleFrame: 5 });
        expect(calls).toEqual([]);

        proc.process([], [makeChannels(2, FRAMES)]);

        expect(calls).toEqual([
            { method: 'render_span', args: [5] },
            { method: 'handle_cc', args: [64, 0] },
            { method: 'note_on', args: [62, 90] },
            { method: 'handle_cc', args: [66, 127] },
            { method: 'render_span', args: [5] },
            { method: 'note_off', args: [60] },
            { method: 'render_span', args: [118] },
        ]);
    });

    it('holds a controller until the block that contains its frame', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        calls.length = 0;

        send(proc, { type: 'cc', cc: 64, value: 127, sampleFrame: 128 });

        vi.stubGlobal('currentFrame', 0);
        proc.process([], [makeChannels(2, FRAMES)]);
        expect(calls.filter((c) => c.method === 'handle_cc')).toEqual([]);

        vi.stubGlobal('currentFrame', 128);
        proc.process([], [makeChannels(2, FRAMES)]);
        expect(calls.filter((c) => c.method === 'handle_cc')).toEqual([{ method: 'handle_cc', args: [64, 127] }]);

        vi.stubGlobal('currentFrame', 0);
    });

    it('keeps a message arriving at exactly the current frame behind a controller already queued for it', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        calls.length = 0;

        vi.stubGlobal('currentFrame', 0);
        send(proc, { type: 'cc', cc: 64, value: 127, sampleFrame: 128 });
        proc.process([], [makeChannels(2, FRAMES)]);

        // The sustain is queued for frame 128; this block starts there, so the
        // note-off stamped 128 must not dispatch on arrival and land ahead of it.
        vi.stubGlobal('currentFrame', 128);
        send(proc, { type: 'noteOff', note: 60, sampleFrame: 128 });
        proc.process([], [makeChannels(2, FRAMES)]);

        expect(calls.filter((c) => c.method !== 'process')).toEqual([
            { method: 'handle_cc', args: [64, 127] },
            { method: 'note_off', args: [60] },
        ]);

        vi.stubGlobal('currentFrame', 0);
    });

    it('applies a controller with no frame or a frame already passed at once', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        calls.length = 0;
        vi.stubGlobal('currentFrame', 1_000);

        send(proc, { type: 'cc', cc: 1, value: 40 });
        send(proc, { type: 'cc', cc: 11, value: 50, sampleFrame: 900 });

        expect(calls).toEqual([
            { method: 'handle_cc', args: [1, 40] },
            { method: 'handle_cc', args: [11, 50] },
        ]);

        vi.stubGlobal('currentFrame', 0);
    });

    it('lets a frameless controller replace a queued move of the same controller number', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        calls.length = 0;
        vi.stubGlobal('currentFrame', 1_000);

        send(proc, { type: 'cc', cc: 11, value: 30, sampleFrame: 1_064 });
        send(proc, { type: 'cc', cc: 11, value: 100 });
        proc.process([], [makeChannels(2, FRAMES)]);

        expect(calls.filter((c) => c.method === 'handle_cc')).toEqual([{ method: 'handle_cc', args: [11, 100] }]);

        vi.stubGlobal('currentFrame', 0);
    });

    it('keeps queued notes and other controller numbers when a frameless controller replaces its own', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        calls.length = 0;
        vi.stubGlobal('currentFrame', 1_000);

        send(proc, { type: 'cc', cc: 1, value: 40, sampleFrame: 1_064 });
        send(proc, { type: 'noteOn', note: 60, velocity: 90, sampleFrame: 1_064 });
        send(proc, { type: 'cc', cc: 11, value: 100 });
        proc.process([], [makeChannels(2, FRAMES)]);

        expect(calls).toEqual([
            { method: 'handle_cc', args: [11, 100] },
            { method: 'render_span', args: [64] },
            { method: 'handle_cc', args: [1, 40] },
            { method: 'note_on', args: [60, 90] },
            { method: 'render_span', args: [64] },
        ]);

        vi.stubGlobal('currentFrame', 0);
    });

    it('keeps controller order through bypass: a framed controller due while bypassed lands before a later one', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        calls.length = 0;
        vi.stubGlobal('currentFrame', 1_000);

        send(proc, { type: 'bypass', bypassed: true });
        send(proc, { type: 'cc', cc: 1, value: 127, sampleFrame: 1_128 });

        vi.stubGlobal('currentFrame', 1_128);
        proc.process([], [makeChannels(2, FRAMES)]);
        vi.stubGlobal('currentFrame', 5_000);
        proc.process([], [makeChannels(2, FRAMES)]);
        send(proc, { type: 'cc', cc: 1, value: 20 });
        send(proc, { type: 'bypass', bypassed: false });
        vi.stubGlobal('currentFrame', 5_128);
        proc.process([], [makeChannels(2, FRAMES)]);

        expect(calls.filter((c) => c.method === 'handle_cc')).toEqual([
            { method: 'handle_cc', args: [1, 127] },
            { method: 'handle_cc', args: [1, 20] },
        ]);

        vi.stubGlobal('currentFrame', 0);
    });

    it('keeps a queued controller when a panic discards the queued notes', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        calls.length = 0;

        send(proc, { type: 'noteOn', note: 60, velocity: 90, sampleFrame: 64 });
        send(proc, { type: 'cc', cc: 64, value: 0, sampleFrame: 64 });
        send(proc, { type: 'allNotesOff' });

        proc.process([], [makeChannels(2, FRAMES)]);

        // The pedal-up the player performed still lands; only the note is gone.
        expect(calls).toEqual([
            { method: 'all_notes_off', args: [] },
            { method: 'render_span', args: [64] },
            { method: 'handle_cc', args: [64, 0] },
            { method: 'render_span', args: [64] },
        ]);
    });

    it('process guards: not-ready and <2-channel outputs bail without instance calls', async () => {
        const proc = await loadProcessor();
        // not ready
        proc.process([], [makeChannels(2, FRAMES)]);
        expect(calls.find((c) => c.method === 'process')).toBeUndefined();

        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        calls.length = 0;
        // mono output
        proc.process([], [makeChannels(1, FRAMES)]);
        expect(calls.find((c) => c.method === 'process')).toBeUndefined();
    });

    it('renders a stereo block and copies the seeded output views', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init' });
        calls.length = 0;

        const output = makeChannels(2, FRAMES);
        proc.process([], [output]);

        for (const sample of output[0]!) {
            expect(sample).toBeCloseTo(0.1, 6);
        }
        for (const sample of output[1]!) {
            expect(sample).toBeCloseTo(0.2, 6);
        }
    });

    it('faults and posts an error when instance.process throws', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init' });
        calls.length = 0;
        processShouldThrow = true;

        proc.process([], [makeChannels(2, FRAMES)]);

        const errors = proc.port.postMessage.mock.calls.filter((c) => (c[0] as { type?: string }).type === 'error');
        expect(errors).toHaveLength(1);

        // After faulting, process() short-circuits.
        calls.length = 0;
        processShouldThrow = false;
        proc.process([], [makeChannels(2, FRAMES)]);
        expect(calls.find((c) => c.method === 'process')).toBeUndefined();
    });

    it('faults and posts an error when a message handled after ready throws', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });
        calls.length = 0;
        proc.port.postMessage.mockClear();
        setParamShouldThrow = true;

        send(proc, { type: 'param', name: 'masterGain', value: 0.5 });

        // The main thread has to hear about it. Before, the report was gated on
        // `!_ready`, so a post-startup throw reached only a worklet console.
        const errors = proc.port.postMessage.mock.calls.filter((c) => (c[0] as { type?: string }).type === 'error');
        expect(errors).toHaveLength(1);
        expect((errors[0]![0] as { message: string }).message).toBe('parameter trap');

        // And the instance stops taking work, exactly as the process() catch
        // already does. Before, `_faulted` stayed false and the next message
        // was handed to a possibly-trapped instance.
        setParamShouldThrow = false;
        send(proc, { type: 'noteOn', note: 60, velocity: 90 });
        expect(calls.find((c) => c.method === 'note_on')).toBeUndefined();

        proc.process([], [makeChannels(2, FRAMES)]);
        expect(calls.find((c) => c.method === 'process')).toBeUndefined();
    });
});
