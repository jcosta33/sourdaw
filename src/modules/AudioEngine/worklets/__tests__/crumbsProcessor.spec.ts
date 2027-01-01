import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    RealFloat32Array,
    installWorkletGlobals,
    makeChannels,
    type GrowableMemory,
    createGrowableMemory,
    resetGrowableMemory,
} from '../../testing/wasmViewGrowthHarness';

// CrumbsProcessor scheduled-note timing. The drain window is the one behaviour
// here that is not observable from CrumbsNode, because it depends on where the
// worklet's `currentFrame` sits relative to the queued sampleFrame.

type CrumbsProcessorLike = {
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: ReturnType<typeof vi.fn> };
    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
};

const { registry } = installWorkletGlobals<CrumbsProcessorLike>();

const HEAP_BYTES = 64 * 1024;
const OUT_LEFT_PTR = 0;
const OUT_RIGHT_PTR = 4096;
const FRAMES = 128;
const memory: GrowableMemory = createGrowableMemory(HEAP_BYTES);

const calls: Array<{ method: string; args: unknown[] }> = [];
let sampleLoadFailure: Error | null = null;
let droppedSampleWrites = 0;
let activeVoices = 0;

class CrumbsInstanceMock {
    active_voices(): number {
        return activeVoices;
    }
    free(): void {
        calls.push({ method: 'free', args: [] });
    }
    note_on(note: number, velocity: number): void {
        activeVoices++;
        calls.push({ method: 'note_on', args: [note, velocity] });
    }
    note_off(note: number): void {
        activeVoices = Math.max(0, activeVoices - 1);
        calls.push({ method: 'note_off', args: [note] });
    }
    note_on_with_channel(note: number, velocity: number, channel: number): void {
        activeVoices++;
        calls.push({ method: 'note_on_with_channel', args: [note, velocity, channel] });
    }
    note_off_with_channel(note: number, channel: number): void {
        activeVoices = Math.max(0, activeVoices - 1);
        calls.push({ method: 'note_off_with_channel', args: [note, channel] });
    }
    note_on_with_voice(note: number, velocity: number, channel: number, voiceId: number): void {
        activeVoices++;
        calls.push({ method: 'note_on_with_voice', args: [note, velocity, channel, voiceId] });
    }
    note_off_with_voice(note: number, voiceId: number): void {
        activeVoices = Math.max(0, activeVoices - 1);
        calls.push({ method: 'note_off_with_voice', args: [note, voiceId] });
    }
    all_notes_off(): void {
        calls.push({ method: 'all_notes_off', args: [] });
    }
    all_sound_off(): void {
        calls.push({ method: 'all_sound_off', args: [] });
    }
    add_sample(_data: Float32Array, _channels: number, _sampleRate: number): number {
        calls.push({ method: 'add_sample', args: [_data, _channels, _sampleRate] });
        if (sampleLoadFailure) {
            throw sampleLoadFailure;
        }
        return 0;
    }
    set_active_sample(id: number): void {
        calls.push({ method: 'set_active_sample', args: [id] });
    }
    dropped_sample_writes(): number {
        calls.push({ method: 'dropped_sample_writes', args: [] });
        return droppedSampleWrites;
    }
    set_param(name: string, value: number): void {
        calls.push({ method: 'set_param', args: [name, value] });
    }
    set_mode(mode: string): void {
        calls.push({ method: 'set_mode', args: [mode] });
    }
    process(frames: number): number {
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
    CrumbsInstance: CrumbsInstanceMock,
}));

const MINIMAL_WASM_MODULE = new WebAssembly.Module(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));

async function loadProcessor(): Promise<CrumbsProcessorLike> {
    await import('../crumbsProcessor');
    const Ctor = registry.get('crumbs-processor');
    if (!Ctor) {
        throw new Error('crumbs-processor was not registered');
    }
    return new Ctor({ processorOptions: { wasmModule: MINIMAL_WASM_MODULE } });
}

function send(proc: CrumbsProcessorLike, data: unknown): void {
    proc.port.onmessage?.({ data });
}

function noteCalls(): string[] {
    return calls.filter((c) => c.method === 'note_on' || c.method === 'note_off').map((c) => c.method);
}

describe('CrumbsProcessor scheduled note queue', () => {
    beforeEach(() => {
        resetGrowableMemory(memory, HEAP_BYTES);
        calls.length = 0;
        sampleLoadFailure = null;
        droppedSampleWrites = 0;
        activeVoices = 0;
        vi.stubGlobal('currentFrame', 0);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('publishes measured voices for held, released and bypassed notes', async () => {
        const proc = await loadProcessor();
        const sab = new SharedArrayBuffer(32 * Float32Array.BYTES_PER_ELEMENT);
        const view = new Float32Array(sab);
        const seq = new Int32Array(sab);
        const output = [[new Float32Array(FRAMES), new Float32Array(FRAMES)]];
        send(proc, { type: 'init' });
        send(proc, { type: 'init-sab', sab, byteOffset: 0 });
        send(proc, { type: 'noteOn', note: 60, velocity: 100 });
        proc.process([], output);
        expect(view[0]).toBe(2);
        expect(Atomics.load(seq, 31)).toBe(2);
        vi.stubGlobal('currentFrame', 2048);
        send(proc, { type: 'noteOff', note: 60 });
        proc.process([], output);
        expect(view[0]).toBe(1);
        vi.stubGlobal('currentFrame', 4096);
        send(proc, { type: 'bypass', bypassed: true });
        proc.process([], output);
        expect(view[0]).toBe(1);
    });

    it('contains a scheduled note trap and does not dispatch it again', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init' });
        send(proc, { type: 'noteOn', note: 60, velocity: 100, sampleFrame: 64 });
        proc.port.postMessage.mockClear();
        const noteOn = vi.spyOn(CrumbsInstanceMock.prototype, 'note_on').mockImplementation(() => {
            throw new Error('scheduled note trap');
        });
        const output = [new Float32Array(FRAMES).fill(9), new Float32Array(FRAMES).fill(9)];

        expect(proc.process([], [output])).toBe(true);
        expect(output[0]).toEqual(new Float32Array(FRAMES));
        expect(output[1]).toEqual(new Float32Array(FRAMES));
        expect(proc.process([], [output])).toBe(true);
        expect(noteOn).toHaveBeenCalledOnce();
        expect(proc.port.postMessage).toHaveBeenCalledExactlyOnceWith({
            type: 'error',
            message: 'Audio processor failed',
            code: 'process-failed',
            frame: 0,
        });
    });

    it('silences a partial render and reports only once after a fault', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init' });
        proc.port.postMessage.mockClear();
        const left = new Float32Array(FRAMES).fill(9);
        const right = new Float32Array(FRAMES).fill(9);
        vi.spyOn(right, 'set').mockImplementation(() => {
            throw new Error('late output fault');
        });

        expect(proc.process([], [[left, right]])).toBe(true);
        expect(left).toEqual(new Float32Array(FRAMES));
        expect(right).toEqual(new Float32Array(FRAMES));
        expect(proc.process([], [[left, right]])).toBe(true);
        expect(proc.port.postMessage).toHaveBeenCalledExactlyOnceWith({
            type: 'error',
            message: 'Audio processor failed',
            code: 'process-failed',
            frame: 0,
        });
    });

    it('acknowledges a sample only after adding and selecting it in the DSP', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init' });
        proc.port.postMessage.mockClear();

        send(proc, {
            type: 'loadSample',
            loadToken: 7,
            data: new Float32Array([0.25, -0.25]),
            channels: 1,
            sampleRate: 48_000,
        });

        expect(calls.map((call) => call.method)).toEqual(['add_sample', 'set_active_sample', 'dropped_sample_writes']);
        expect(proc.port.postMessage).toHaveBeenCalledWith({
            type: 'sampleLoaded',
            loadToken: 7,
            droppedWrites: 0,
        });
    });

    it('reports refused sample writes on the load ack', async () => {
        // A full pool refuses writes as a counted no-op (PR #2033); the ack is
        // the only channel the main thread has for noticing, so the count must
        // ride it rather than vanish inside the worklet.
        const proc = await loadProcessor();
        send(proc, { type: 'init' });
        proc.port.postMessage.mockClear();
        droppedSampleWrites = 3;

        send(proc, {
            type: 'loadSample',
            loadToken: 9,
            data: new Float32Array([0.25]),
            channels: 1,
            sampleRate: 48_000,
        });

        expect(proc.port.postMessage).toHaveBeenCalledWith({
            type: 'sampleLoaded',
            loadToken: 9,
            droppedWrites: 3,
        });
    });

    it('correlates a DSP sample-commit failure with the requested load', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const proc = await loadProcessor();
        send(proc, { type: 'init' });
        proc.port.postMessage.mockClear();
        sampleLoadFailure = new Error('sample pool exhausted');

        send(proc, {
            type: 'loadSample',
            loadToken: 11,
            data: new Float32Array([0.5]),
            channels: 1,
            sampleRate: 48_000,
        });

        expect(proc.port.postMessage).toHaveBeenCalledWith({
            type: 'sampleLoadError',
            loadToken: 11,
            message: 'sample pool exhausted',
        });
        expect(calls.map((call) => call.method)).toEqual(['add_sample']);
        expect(errorSpy).toHaveBeenCalledWith('CrumbsProcessor error:', sampleLoadFailure);
    });

    it('frees its sample pool, ignores later messages, and terminates after disposal', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init' });
        calls.length = 0;

        send(proc, { type: 'dispose' });
        send(proc, {
            type: 'loadSample',
            loadToken: 17,
            data: new Float32Array([0.25]),
            channels: 1,
            sampleRate: 48_000,
        });

        expect(calls.map((call) => call.method)).toEqual(['free']);
        expect(proc.process([], [makeChannels(2, FRAMES)])).toBe(false);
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
        expect(noteCalls()).toEqual(['note_on']);

        vi.stubGlobal('currentFrame', 128);
        proc.process([], [makeChannels(2, FRAMES)]);
        expect(noteCalls()).toEqual(['note_on', 'note_off']);

        vi.stubGlobal('currentFrame', 0);
    });

    it('sounds a note at exactly currentFrame even while bypassed, where a queued one is withheld', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init' });
        send(proc, { type: 'bypass', bypassed: true });
        calls.length = 0;

        // The `> currentFrame` enqueue guard is NOT the drain bound restated: it
        // decides whether a message enters the queue at all. Both paths would
        // otherwise reach the instance in the same block, because _drainQueue
        // runs inside the very next process(). What separates them is that the
        // queue can be abandoned — process() early-returns while bypassed (and
        // when faulted, or on a malformed output), so a queued event never
        // drains. Dispatching a same-frame event immediately keeps it out of
        // that trap; queueing it would silently drop it.
        vi.stubGlobal('currentFrame', 256);
        send(proc, { type: 'noteOn', note: 64, velocity: 70, sampleFrame: 256 });
        send(proc, { type: 'noteOn', note: 67, velocity: 70, sampleFrame: 257 });

        proc.process([], [makeChannels(2, FRAMES)]);

        // Note 64 (== currentFrame) sounded; note 67 (> currentFrame) is stuck
        // in a queue this bypassed block will never drain.
        expect(noteCalls()).toEqual(['note_on']);
        expect(calls.filter((c) => c.method === 'note_on').map((c) => c.args[0])).toEqual([64]);

        vi.stubGlobal('currentFrame', 0);
    });

    it('forwards the MIDI channel and source voice identity to the sampler', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init' });
        calls.length = 0;

        send(proc, { type: 'noteOn', note: 60, velocity: 100, channel: 4, voiceId: 77 });
        send(proc, { type: 'noteOff', note: 60, channel: 4, voiceId: 77 });
        proc.process([], [makeChannels(2, FRAMES)]);

        expect(calls.filter((call) => call.method.startsWith('note_'))).toEqual([
            { method: 'note_on_with_voice', args: [60, 100, 4, 77] },
            { method: 'note_off_with_voice', args: [60, 77] },
        ]);
    });
});
