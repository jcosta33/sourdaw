import { WasmView } from './wasmView';

import type { LevainInstance } from '../wasm/daw_dsp.js';

export type LevainOutput = [left: Float32Array, right?: Float32Array, ...rest: (Float32Array | undefined)[]];

export function hasLevainOutput(output: (Float32Array | undefined)[] | undefined): output is LevainOutput {
    return Boolean(output && output.length >= 2 && output[0]);
}

export class LevainRenderOutput {
    private readonly _instance: LevainInstance;
    private readonly _memory: WebAssembly.Memory;
    private readonly _outLeftView = new WasmView();
    private readonly _outRightView = new WasmView();

    constructor(instance: LevainInstance, memory: WebAssembly.Memory) {
        this._instance = instance;
        this._memory = memory;
    }

    beginQuantum(frames: number): void {
        if (!this._instance.begin_render_quantum(frames)) {
            throw new Error('Levain DSP refused a render quantum');
        }
    }

    writeQuantum(output: LevainOutput, frames: number): void {
        const leftPtr = this._instance.process(frames);
        const rightPtr = this._instance.get_right_ptr();
        // A process call can grow linear memory and detach its old
        // buffer (audit RT-7). Map the output after the call.
        const buffer = this._memory.buffer;
        output[0].set(this._outLeftView.get(buffer, leftPtr, frames));
        const outRight = output[1];
        if (outRight) {
            outRight.set(this._outRightView.get(buffer, rightPtr, frames));
        }
    }

    writeSpan(output: LevainOutput, quantumFrames: number, start: number, end: number): void {
        const leftPtr = this._instance.process_render_span(end - start);
        if (leftPtr === 0) {
            throw new Error('Levain DSP refused a render span');
        }
        const rightPtr = this._instance.get_right_ptr();
        // Every span writes the prefix of the same WASM buffers. Keep the
        // cached view length at the quantum size so spans don't allocate views.
        const buffer = this._memory.buffer;
        const left = this._outLeftView.get(buffer, leftPtr, quantumFrames);
        const outLeft = output[0];
        for (let frame = start; frame < end; frame++) {
            outLeft[frame] = left[frame - start] ?? Number.NaN;
        }
        const outRight = output[1];
        if (outRight) {
            const right = this._outRightView.get(buffer, rightPtr, quantumFrames);
            for (let frame = start; frame < end; frame++) {
                outRight[frame] = right[frame - start] ?? Number.NaN;
            }
        }
    }
}
