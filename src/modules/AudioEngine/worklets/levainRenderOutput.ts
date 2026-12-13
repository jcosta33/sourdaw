import type { LevainInstance } from '../wasm/daw_dsp.js';

import { WasmView } from './wasmView';

export class LevainRenderOutput {
    private readonly _outLeftView = new WasmView();
    private readonly _outRightView = new WasmView();

    writeQuantum(
        inst: LevainInstance,
        memory: WebAssembly.Memory,
        out0: Float32Array,
        out1: Float32Array | undefined,
        processFrames: number
    ): void {
        const leftPtr = inst.process(processFrames);
        const rightPtr = inst.get_right_ptr();
        // A process call can grow linear memory and detach its old
        // buffer (audit RT-7). Map the output after the call.
        const buffer = memory.buffer;
        out0.set(this._outLeftView.get(buffer, leftPtr, processFrames));
        if (out1) {
            out1.set(this._outRightView.get(buffer, rightPtr, processFrames));
        }
    }

    writeSpan(
        inst: LevainInstance,
        memory: WebAssembly.Memory,
        outLeft: Float32Array,
        outRight: Float32Array | undefined,
        quantumFrames: number,
        start: number,
        end: number
    ): void {
        const leftPtr = inst.process_render_span(end - start);
        if (leftPtr === 0) {
            throw new Error('Levain DSP refused a render span');
        }
        const rightPtr = inst.get_right_ptr();
        // Every span writes the prefix of the same WASM buffers. Keep the
        // cached view length at the quantum size so spans don't allocate views.
        const buffer = memory.buffer;
        const left = this._outLeftView.get(buffer, leftPtr, quantumFrames);
        for (let frame = start; frame < end; frame++) {
            outLeft[frame] = left[frame - start]!;
        }
        if (outRight) {
            const right = this._outRightView.get(buffer, rightPtr, quantumFrames);
            for (let frame = start; frame < end; frame++) {
                outRight[frame] = right[frame - start]!;
            }
        }
    }
}
