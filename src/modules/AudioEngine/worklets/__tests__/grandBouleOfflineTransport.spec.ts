import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, it, expect, beforeAll, vi } from 'vitest';

/**
 * Grand Boule offline-host proof. The distributed module is compiled and
 * passed into the real processor. The generated constructor is mocked only to
 * make 64-voice construction, dispatch, and block transfer deterministic.
 */

const HOST_SAMPLE_RATE = 48_000;
const QUANTUM_FRAMES = 128;
/** The host requests its 64-voice ceiling from the generated constructor. */
const VOICE_COUNT = 64;
/** Lowest MIDI note of an 88-key piano; 64 voices from here stay in range. */
const LOWEST_PIANO_NOTE = 21;

const WASM_PATH = resolve(process.cwd(), 'public/wasm/daw-dsp/daw_dsp_bg.wasm');

type ProcessorLike = { process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean };
type HarnessPort = {
    onmessage: ((event: MessageEvent) => void) | null;
    postMessage: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
};

const wasmStub = vi.hoisted(() => {
    const memory = new WebAssembly.Memory({ initial: 1 });
    const maxBlockFrames = 4096;
    const leftPtr = 0;
    const rightPtr = maxBlockFrames * Float32Array.BYTES_PER_ELEMENT;

    class SyntheticTransportInstance {
        readonly phases = new Map<number, number>();

        constructor(
            readonly instanceSampleRate: number,
            readonly voiceCount: number
        ) {}

        push_note_on(midiNote: number, _velocity: number, _channel: number, _offset: number): boolean {
            this.phases.set(midiNote, this.phases.get(midiNote) ?? 0);
            return true;
        }
        push_note_off(midiNote: number, _offset: number): boolean {
            this.phases.delete(midiNote);
            return true;
        }
        push_note_off_on_channel(midiNote: number, _channel: number, _offset: number): boolean {
            this.phases.delete(midiNote);
            return true;
        }
        push_note_expression(): boolean {
            return true;
        }
        set_param(): void {}
        push_sustain(): boolean {
            return true;
        }
        push_una_corda(): boolean {
            return true;
        }
        push_sostenuto(): boolean {
            return true;
        }
        note_on_midi2(): void {}
        set_temperament(): void {}
        all_notes_off(): void {
            this.phases.clear();
        }

        process(frames: number): number {
            const left = new Float32Array(memory.buffer, leftPtr, frames);
            const right = new Float32Array(memory.buffer, rightPtr, frames);
            left.fill(0);
            right.fill(0);
            for (const [midiNote, phase] of this.phases) {
                const step = (2 * Math.PI * (440 * 2 ** ((midiNote - 69) / 12))) / this.instanceSampleRate;
                for (let index = 0; index < frames; index++) {
                    const sample = Math.sin(phase + step * index) * 0.3;
                    left[index] = (left[index] ?? 0) + sample;
                    right[index] = (right[index] ?? 0) + sample;
                }
                this.phases.set(midiNote, phase + step * frames);
            }
            return leftPtr;
        }

        get_right_ptr(): number {
            return rightPtr;
        }

        readonly free = vi.fn();
    }

    const instances: SyntheticTransportInstance[] = [];
    const initModules: WebAssembly.Module[] = [];
    return {
        memory,
        SyntheticTransportInstance,
        instances,
        initModules,
    };
});

vi.mock('../../wasm/daw_dsp.js', () => ({
    initSync: ({ module }: { module: WebAssembly.Module }) => {
        wasmStub.initModules.push(module);
        return { memory: wasmStub.memory };
    },
    GrandBouleInstance: class extends wasmStub.SyntheticTransportInstance {
        constructor(sampleRate: number, voiceCount: number) {
            super(sampleRate, voiceCount);
            wasmStub.instances.push(this);
        }
    },
}));

const processorRegistry = new Map<string, new (...args: unknown[]) => ProcessorLike>();
let pendingProcessorPort: HarnessPort | null = null;
let harnessFrame = 0;

class AudioWorkletProcessorShim {
    readonly port: HarnessPort;
    constructor() {
        if (!pendingProcessorPort) {
            throw new Error('AudioWorkletProcessorShim constructed outside the harness');
        }
        this.port = pendingProcessorPort;
    }
}

describe('the Grand Boule offline host transport', () => {
    let processor: ProcessorLike;
    let port: HarnessPort;
    let compiledWasmModule: WebAssembly.Module;

    beforeAll(async () => {
        Object.defineProperty(globalThis, 'currentFrame', { configurable: true, get: () => harnessFrame });
        Object.defineProperty(globalThis, 'sampleRate', { configurable: true, get: () => HOST_SAMPLE_RATE });
        vi.stubGlobal('AudioWorkletProcessor', AudioWorkletProcessorShim);
        vi.stubGlobal('registerProcessor', (name: string, ctor: new (...args: unknown[]) => ProcessorLike) => {
            processorRegistry.set(name, ctor);
        });

        await import('../grandBouleOfflineProcessor');
        const Processor = processorRegistry.get('grand-boule-offline-processor');
        if (!Processor) {
            throw new Error('grand-boule-offline-processor was not registered');
        }

        // Compile where the real node factory does: outside the processor and
        // once, before constructing the worklet instance.
        const wasmBytes = readFileSync(WASM_PATH);
        compiledWasmModule = new WebAssembly.Module(
            wasmBytes.buffer.slice(wasmBytes.byteOffset, wasmBytes.byteOffset + wasmBytes.byteLength)
        );
        const inner: HarnessPort = { onmessage: null, postMessage: vi.fn(), close: vi.fn() };
        pendingProcessorPort = inner;
        try {
            processor = new Processor({ processorOptions: { wasmModule: compiledWasmModule } });
        } finally {
            pendingProcessorPort = null;
        }
        port = inner;

        port.onmessage?.({ data: { type: 'init' } } as MessageEvent);
    });

    it('forwards the exact compiled module to initSync, dispatches 64 notes, and transfers synthetic audio', () => {
        for (let voice = 0; voice < VOICE_COUNT; voice++) {
            port.onmessage?.({
                data: { type: 'noteOn', midiNote: LOWEST_PIANO_NOTE + voice, velocity: 0.9 },
            } as MessageEvent);
        }

        const left = new Float32Array(QUANTUM_FRAMES);
        const right = new Float32Array(QUANTUM_FRAMES);
        harnessFrame = 0;

        expect(processor.process([], [[left, right]])).toBe(true);
        expect(port.postMessage).toHaveBeenCalledWith({ type: 'ready' });
        expect(wasmStub.initModules).toEqual([compiledWasmModule]);
        expect(wasmStub.initModules[0]).toBe(compiledWasmModule);
        expect(wasmStub.instances).toHaveLength(1);
        expect(wasmStub.instances[0]).toMatchObject({
            instanceSampleRate: HOST_SAMPLE_RATE,
            voiceCount: VOICE_COUNT,
        });
        expect(wasmStub.instances[0]?.phases.size).toBe(VOICE_COUNT);
        expect(left.some((sample) => Math.abs(sample) > 0.001)).toBe(true);
        expect(right).toEqual(left);
    });

    function createInitializedOfflineProcessor() {
        const Processor = processorRegistry.get('grand-boule-offline-processor');
        if (!Processor) {
            throw new Error('grand-boule-offline-processor was not registered');
        }
        const localPort: HarnessPort = { onmessage: null, postMessage: vi.fn(), close: vi.fn() };
        pendingProcessorPort = localPort;
        let localProcessor: ProcessorLike;
        try {
            localProcessor = new Processor({ processorOptions: { wasmModule: compiledWasmModule } });
        } finally {
            pendingProcessorPort = null;
        }
        localPort.onmessage?.({ data: { type: 'init' } } as MessageEvent);
        const createdInstance = wasmStub.instances[wasmStub.instances.length - 1];
        if (!createdInstance) {
            throw new Error('grand-boule-offline-processor did not construct a WASM instance');
        }
        return { localProcessor, localPort, createdInstance };
    }

    it('frees its WASM instance, closes its port, outputs silence, and returns false on dispose', () => {
        const { localProcessor, localPort, createdInstance } = createInitializedOfflineProcessor();

        const savedHandler = localPort.onmessage;
        savedHandler?.({ data: { type: 'dispose' } } as MessageEvent);

        expect(createdInstance.free).toHaveBeenCalledTimes(1);
        expect(localPort.close).toHaveBeenCalledTimes(1);
        expect(localPort.onmessage).toBeNull();

        // Queued/in-flight messages after dispose must neither revive nor reply.
        const postsBeforeReplay = localPort.postMessage.mock.calls.length;
        savedHandler?.({ data: { type: 'dispose' } } as MessageEvent);
        savedHandler?.({ data: { type: 'init' } } as MessageEvent);
        savedHandler?.({ data: { type: 'runtimeHealthCheck', requestId: 99 } } as MessageEvent);
        expect(createdInstance.free).toHaveBeenCalledTimes(1);
        expect(localPort.close).toHaveBeenCalledTimes(1);
        expect(localPort.postMessage.mock.calls.length).toBe(postsBeforeReplay);

        const left = new Float32Array(QUANTUM_FRAMES).fill(1);
        const right = new Float32Array(QUANTUM_FRAMES).fill(-1);
        expect(localProcessor.process([], [[left, right]])).toBe(false);
        expect(Array.from(left).every((sample) => sample === 0)).toBe(true);
        expect(Array.from(right).every((sample) => sample === 0)).toBe(true);
    });

    it('frees its WASM instance, closes its port, outputs silence, and returns false on shutdown', () => {
        const { localProcessor, localPort, createdInstance } = createInitializedOfflineProcessor();

        localPort.onmessage?.({ data: { type: 'shutdown' } } as MessageEvent);

        expect(createdInstance.free).toHaveBeenCalledTimes(1);
        expect(localPort.close).toHaveBeenCalledTimes(1);
        expect(localPort.onmessage).toBeNull();

        const left = new Float32Array(QUANTUM_FRAMES).fill(1);
        const right = new Float32Array(QUANTUM_FRAMES).fill(-1);
        expect(localProcessor.process([], [[left, right]])).toBe(false);
        expect(Array.from(left).every((sample) => sample === 0)).toBe(true);
        expect(Array.from(right).every((sample) => sample === 0)).toBe(true);
    });

    it('still closes its port and stops processing if freeing the WASM instance throws during dispose', () => {
        const { localProcessor, localPort, createdInstance } = createInitializedOfflineProcessor();
        const freeError = new Error('wasm instance already trapped');
        createdInstance.free.mockImplementationOnce(() => {
            throw freeError;
        });
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

        try {
            expect(() => {
                localPort.onmessage?.({ data: { type: 'dispose' } } as MessageEvent);
            }).not.toThrow();

            expect(consoleError).toHaveBeenCalledWith('GrandBouleOfflineProcessor dispose failed:', freeError);
            expect(createdInstance.free).toHaveBeenCalledTimes(1);
            expect(localPort.close).toHaveBeenCalledTimes(1);
            expect(localPort.onmessage).toBeNull();

            const left = new Float32Array(QUANTUM_FRAMES).fill(1);
            const right = new Float32Array(QUANTUM_FRAMES).fill(-1);
            expect(localProcessor.process([], [[left, right]])).toBe(false);
            expect(Array.from(left).every((sample) => sample === 0)).toBe(true);
            expect(Array.from(right).every((sample) => sample === 0)).toBe(true);
        } finally {
            consoleError.mockRestore();
        }
    });
});
