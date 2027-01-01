import { vi } from 'vitest';

import { TOASTER_PAD_PARAM_IDS } from '../models/ToasterPadParamIds';

/** The declared id for a pad parameter name; a missing entry fails the spec loudly. */
export function padParamId(name: string): number {
    const id = TOASTER_PAD_PARAM_IDS[name];
    if (id === undefined) {
        throw new TypeError(`TOASTER_PAD_PARAM_IDS is missing ${name}`);
    }
    return id;
}

// --- Worklet global scope shims -------------------------------------------
const registry = new Map<string, new (...args: unknown[]) => ToasterProcessorLike>();

class AudioWorkletProcessorShim {
    port = {
        onmessage: null as ((event: { data: unknown }) => void) | null,
        postMessage: vi.fn(),
    };
}

export type ToasterProcessorLike = {
    port: {
        onmessage: ((event: { data: unknown }) => void) | null;
        postMessage: (msg: unknown) => void;
    };
    _queue: unknown[];
    _queueHead: number;
    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
};

vi.stubGlobal('AudioWorkletProcessor', AudioWorkletProcessorShim);
vi.stubGlobal('registerProcessor', (name: string, proc: new (...args: unknown[]) => ToasterProcessorLike) => {
    registry.set(name, proc);
});
vi.stubGlobal('sampleRate', 48000);
vi.stubGlobal('currentFrame', 0);

// --- WASM module mock ------------------------------------------------------
export const noteOffCalls: number[] = [];
export const noteOnCalls: number[] = [];
export const noteOnChannelCalls: Array<[number, number, number, number]> = [];
export const noteOffChannelCalls: Array<[number, number]> = [];
export const noteOnVoiceCalls: Array<[number, number, number, number, number]> = [];
export const noteOffVoiceCalls: Array<[number, number]> = [];
export const padParamCalls: Array<[number, string, number]> = [];
export const padParamByIdCalls: Array<[number, number, number]> = [];
export const padParamLockByIdCalls: Array<[number, number, number]> = [];
export const padDryRoutedCalls: Array<[number, boolean]> = [];
export const paramByIdCalls: Array<[number, number]> = [];
export const kitParamCalls: Array<[string, number]> = [];
export const processCalls: number[] = [];
export const advanceSilenceCalls: number[] = [];
export const toasterMockState: {
    padZeroDryRouted: boolean;
    lifecycleState: number;
    noteOnShouldThrow: boolean;
    toasterInitShouldThrow: unknown;
} = {
    padZeroDryRouted: false,
    lifecycleState: 0,
    noteOnShouldThrow: false,
    // When non-null, initSync throws this value (used to cover the String(error)
    // arm and the error-after-ready arm of the onmessage catch).
    toasterInitShouldThrow: null,
};
export const WASM_BLOCK_SAMPLES = 4096;
const WASM_CHANNEL_BYTES = WASM_BLOCK_SAMPLES * Float32Array.BYTES_PER_ELEMENT;
export const WASM_HEAP = new ArrayBuffer((2 + 16 * 2) * WASM_CHANNEL_BYTES);

export class ToasterInstanceMock {
    note_on(pad: number): void {
        if (toasterMockState.noteOnShouldThrow) {
            throw new Error('scheduled note trap');
        }
        noteOnCalls.push(pad);
        toasterMockState.lifecycleState = 0;
    }
    note_off(pad: number): void {
        noteOffCalls.push(pad);
    }
    note_on_with_channel(pad: number, velocity: number, midiNote: number, channel: number): void {
        noteOnChannelCalls.push([pad, velocity, midiNote, channel]);
    }
    note_off_with_channel(pad: number, channel: number): void {
        noteOffChannelCalls.push([pad, channel]);
    }
    note_on_with_voice(pad: number, velocity: number, midiNote: number, channel: number, voiceId: number): void {
        noteOnVoiceCalls.push([pad, velocity, midiNote, channel, voiceId]);
    }
    note_off_with_voice(pad: number, voiceId: number): void {
        noteOffVoiceCalls.push([pad, voiceId]);
    }
    set_param(name: string, value: number): void {
        kitParamCalls.push([name, value]);
    }
    set_param_by_id(paramId: number, value: number): void {
        paramByIdCalls.push([paramId, value]);
    }
    set_pad_param(pad: number, name: string, value: number): void {
        padParamCalls.push([pad, name, value]);
    }
    set_pad_param_by_id(pad: number, paramId: number, value: number): void {
        padParamByIdCalls.push([pad, paramId, value]);
    }
    set_pad_param_lock_by_id(pad: number, paramId: number, value: number): void {
        padParamLockByIdCalls.push([pad, paramId, value]);
    }
    set_pad_dry_routed(pad: number, routed: boolean): void {
        padDryRoutedCalls.push([pad, routed]);
        if (pad === 0) {
            toasterMockState.padZeroDryRouted = routed;
        }
    }
    reset_pad_dry_routing(): void {
        toasterMockState.padZeroDryRouted = false;
    }
    advance_silence(frames: number): void {
        advanceSilenceCalls.push(frames);
    }
    lifecycle_state(): number {
        return toasterMockState.lifecycleState;
    }
    process(frames: number): number {
        processCalls.push(frames);
        const heap = new Float32Array(WASM_HEAP);
        heap.fill(0);
        heap.subarray(0, frames).fill(toasterMockState.padZeroDryRouted ? 0 : 0.25);
        heap.subarray(WASM_BLOCK_SAMPLES, WASM_BLOCK_SAMPLES + frames).fill(
            toasterMockState.padZeroDryRouted ? 0 : 0.5
        );
        heap.subarray(2 * WASM_BLOCK_SAMPLES, 2 * WASM_BLOCK_SAMPLES + frames).fill(0.75);
        heap.subarray(3 * WASM_BLOCK_SAMPLES, 3 * WASM_BLOCK_SAMPLES + frames).fill(1);
        heap.subarray(4 * WASM_BLOCK_SAMPLES, 4 * WASM_BLOCK_SAMPLES + frames).fill(-0.25);
        heap.subarray(5 * WASM_BLOCK_SAMPLES, 5 * WASM_BLOCK_SAMPLES + frames).fill(-0.5);
        return 0;
    }
    get_right_ptr(): number {
        return WASM_CHANNEL_BYTES;
    }
}

vi.mock('../wasm/daw_dsp.js', () => ({
    initSync: vi.fn(() => {
        if (toasterMockState.toasterInitShouldThrow !== null) {
            // eslint-disable-next-line @typescript-eslint/only-throw-error -- intentionally throws a non-Error value to exercise the String(error) catch arm
            throw toasterMockState.toasterInitShouldThrow;
        }
        return { memory: { buffer: WASM_HEAP } };
    }),
    ToasterInstance: ToasterInstanceMock,
}));

export const MINIMAL_WASM_MODULE = new WebAssembly.Module(
    new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
);

export async function loadProcessor(): Promise<ToasterProcessorLike> {
    await import('../worklets/toasterProcessor');
    const Ctor = registry.get('toaster-processor');
    if (!Ctor) {
        throw new Error('toaster-processor was not registered');
    }
    return new Ctor({ processorOptions: { wasmModule: MINIMAL_WASM_MODULE } });
}

export function send(proc: ToasterProcessorLike, data: unknown): void {
    proc.port.onmessage?.({ data });
}

export function resetToasterProcessorHarness(): void {
    noteOffCalls.length = 0;
    noteOnCalls.length = 0;
    noteOnChannelCalls.length = 0;
    noteOffChannelCalls.length = 0;
    noteOnVoiceCalls.length = 0;
    noteOffVoiceCalls.length = 0;
    padParamCalls.length = 0;
    padParamByIdCalls.length = 0;
    padParamLockByIdCalls.length = 0;
    padDryRoutedCalls.length = 0;
    paramByIdCalls.length = 0;
    kitParamCalls.length = 0;
    processCalls.length = 0;
    advanceSilenceCalls.length = 0;
    toasterMockState.padZeroDryRouted = false;
    toasterMockState.lifecycleState = 0;
    toasterMockState.noteOnShouldThrow = false;
    toasterMockState.toasterInitShouldThrow = null;
    vi.stubGlobal('currentFrame', 0);
}
