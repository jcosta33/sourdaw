/**
 * AudioWorkletProcessor for the ProofChamber reverb (Dutch Oven).
 *
 * Uses the generated wasm-bindgen JS bindings via initSync so all WASM memory
 * management is handled by the generated glue — no manual malloc/free.
 *
 * Effect processor: reads from inputs[0], writes to outputs[0].
 *
 * Messages from main thread:
 *   { type: 'init' }
 *   { type: 'param', name, value }
 *   { type: 'bypass', bypassed }
 */

import {
    advanceWorkletFrameClock,
    createWorkletFrameClock,
    WORKLET_RENDER_QUANTUM_FRAMES,
} from '#/infra/audioWorklet/workletFrameClock';

import { createLatencyReport, REPORT_LATENCY_MESSAGE_TYPE } from '../models/OfflineLatencyReport';
import { applyProofChamberParam } from '../models/OfflineParamReplay';
import { PROOF_CHAMBER_AUTOMATION_PARAM_IDS } from '../models/ProofChamberAutomationParams';
import { resolveProcessorWasmModule } from '../transformers/resolveProcessorWasmModule';
import { initSync, ProofChamberInstance } from '../wasm/proof_chamber.js';

import {
    ALWAYS_ACTIVE_HOLDOVER,
    EffectRestGate,
    isBlockSilent,
    isOutputQuiet,
} from './effectRestGate';
import { WasmView } from './wasmView';
import { createProcessFault, reportProcessFault } from './workletProcessFault';

/**
 * The offline automation ordinals this worklet will forward to the engine,
 * **derived** from the shared table rather than restated.
 *
 * The guard below used to read `paramId > 1` — the ordinal bound written inline,
 * not even as a named constant, in a file that could not see the two-key table
 * it was restating. A third parameter added to that table would have been
 * dropped here without a sound, the same shape as the Fermenter `oscWaveform`
 * bug.
 *
 * A **set**, not a bound: `PROOF_CHAMBER_AUTOMATION_PARAM_IDS` is a `Record`, so
 * nothing forces its ordinals to stay dense `0..n-1`, and `<= max` is only a
 * valid test while they are. Membership is what the contract actually wants —
 * admit exactly the ordinals the crate can dispatch. Built once at module scope;
 * `Set.has` on the message path allocates nothing.
 */
const PROOF_CHAMBER_AUTOMATION_ORDINALS: ReadonlySet<number> = new Set(
    Object.values(PROOF_CHAMBER_AUTOMATION_PARAM_IDS)
);

function hasInvalidSpan(
    frames: number,
    rightIn: Float32Array | undefined,
    out0: Float32Array,
    out1: Float32Array
): boolean {
    return (
        frames > 1024 ||
        (rightIn !== undefined && rightIn.length < frames) ||
        out0.length < frames ||
        out1.length < frames
    );
}

type ParamAutomationSegment = {
    startFrame: number;
    endFrame: number;
    startValue: number;
    endValue: number;
};

type ParamAutomationSchedule = {
    paramId: number;
    segments: ParamAutomationSegment[];
    segmentIndex: number;
    lastValue: number | undefined;
};

type ProofChamberMsg =
    | { type: 'init' }
    | { type: 'param'; name: string; value: number }
    | { type: 'paramAutomation'; paramId: number; segments: ParamAutomationSegment[] }
    | { type: 'bypass'; bypassed: boolean }
    | { type: typeof REPORT_LATENCY_MESSAGE_TYPE };

class ProofChamberProcessor extends AudioWorkletProcessor {
    _instance: ProofChamberInstance | null = null;
    _memory: WebAssembly.Memory | null = null;
    _ready = false;
    _clock = createWorkletFrameClock();
    _faulted = false;
    _processFault = createProcessFault();
    _bypassed = false;
    _paramAutomation: ParamAutomationSchedule[] = [];
    _restGate = new EffectRestGate();
    _modDepth = 0.3;
    _algorithm = 0;
    // Cached WASM channel views — reused for input and output across render
    // quanta, and revalidated on memory.grow().
    _leftView = new WasmView();
    _rightView = new WasmView();

    get isResting(): boolean {
        return this._restGate.isResting;
    }

    get restedBlocks(): number {
        return this._restGate.restedBlocks;
    }

    constructor(...args: unknown[]) {
        super();
        let wasmModule = resolveProcessorWasmModule(args[0]);
        this.port.onmessage = (event: MessageEvent<ProofChamberMsg>) => {
            const msg = event.data;
            try {
                if (msg.type === 'init') {
                    if (this._ready) {
                        return;
                    }
                    if (!wasmModule) {
                        throw new TypeError('ProofChamberProcessor requires a compiled WASM module');
                    }
                    this._initWasm(wasmModule);
                    wasmModule = null;
                } else if (msg.type === 'bypass') {
                    this._bypassed = msg.bypassed;
                    this._restGate.wake();
                } else if (msg.type === 'paramAutomation' && this._instance !== null && !this._faulted) {
                    this._setParamAutomation(msg.paramId, msg.segments);
                    this._restGate.wake();
                } else if (msg.type === 'param' && this._instance !== null && !this._faulted) {
                    applyProofChamberParam(this._instance, msg.name, msg.value);
                    this._trackRestParam(msg.name, msg.value);
                    this._restGate.wake();
                } else if (msg.type === REPORT_LATENCY_MESSAGE_TYPE) {
                    this._reportLatency();
                }
            } catch (error) {
                // Same policy as the process() catch below. A throw at the wasm
                // boundary may leave the instance trapped, and a trap carries no
                // message, so it cannot be told apart from a recoverable error.
                // Reporting only while `!_ready` left a post-startup fault in a
                // worklet console, with the device still accepting work after.
                console.error('ProofChamberProcessor error:', error);
                this._faulted = true;
                this.port.postMessage({
                    type: 'error',
                    message: error instanceof Error ? error.message : String(error),
                });
            }
        };
    }

    _trackRestParam(name: string, value: number): void {
        if (!Number.isFinite(value)) {
            return;
        }
        if (name === 'mod_depth') {
            this._modDepth = Math.min(1, Math.max(0, value));
        } else if (name === 'algorithm') {
            this._algorithm = Math.trunc(Math.min(255, Math.max(0, value)));
        }
    }

    _reportLatency(): void {
        if (this._instance === null || this._faulted) {
            this.port.postMessage(createLatencyReport(null));
            return;
        }
        this.port.postMessage(createLatencyReport(this._instance.get_latency()));
    }

    _initWasm(wasmModule: WebAssembly.Module): void {
        const wasmExports = initSync({ module: wasmModule });
        this._memory = wasmExports.memory;
        this._instance = new ProofChamberInstance(sampleRate);
        this._ready = true;
        // Include the aligned convolution latency (GLOBAL_LATENCY = 128) so
        // the device registry can report it for host PDC — mirrors the ready
        // handshake GlutenProcessor, BacteriaProcessor and ProofProcessor use.
        this.port.postMessage({ type: 'ready', latency: this._instance.get_latency() });
    }

    _setParamAutomation(paramId: number, segments: ParamAutomationSegment[]): void {
        if (!Number.isInteger(paramId) || !PROOF_CHAMBER_AUTOMATION_ORDINALS.has(paramId) || segments.length === 0) {
            return;
        }
        const schedule: ParamAutomationSchedule = { paramId, segments, segmentIndex: 0, lastValue: undefined };
        const existingIndex = this._paramAutomation.findIndex((candidate) => candidate.paramId === paramId);
        if (existingIndex >= 0) {
            this._paramAutomation[existingIndex] = schedule;
        } else {
            this._paramAutomation.push(schedule);
        }
    }

    _applyParamAutomation(frame: number): void {
        const inst = this._instance;
        if (!inst) {
            return;
        }
        for (let scheduleIndex = 0; scheduleIndex < this._paramAutomation.length; scheduleIndex++) {
            const schedule = this._paramAutomation[scheduleIndex]!;
            while (
                schedule.segmentIndex < schedule.segments.length - 1 &&
                frame >= schedule.segments[schedule.segmentIndex]!.endFrame
            ) {
                schedule.segmentIndex++;
            }
            const segment = schedule.segments[schedule.segmentIndex]!;
            if (frame < segment.startFrame) {
                continue;
            }
            let value = segment.startValue;
            if (segment.endFrame <= segment.startFrame || frame >= segment.endFrame) {
                value = segment.endValue;
            } else if (frame > segment.startFrame) {
                const fraction = (frame - segment.startFrame) / (segment.endFrame - segment.startFrame);
                value = segment.startValue + (segment.endValue - segment.startValue) * fraction;
            }
            if (value !== schedule.lastValue) {
                inst.set_param_by_id(schedule.paramId, value);
                schedule.lastValue = value;
                if (schedule.paramId === PROOF_CHAMBER_AUTOMATION_PARAM_IDS.mod_depth && Number.isFinite(value)) {
                    this._modDepth = Math.min(1, Math.max(0, value));
                }
                this._restGate.wake();
            }
        }
    }

    _passthrough(input: Float32Array[] | undefined, output: Float32Array[] | undefined): void {
        if (!input || !output) {
            return;
        }
        for (let ch = 0; ch < Math.min(input.length, output.length); ch++) {
            const inCh = input[ch];
            const outCh = output[ch];
            if (inCh && outCh) {
                const copiedFrames = Math.min(inCh.length, outCh.length);
                for (let frame = 0; frame < copiedFrames; frame++) {
                    outCh[frame] = inCh[frame]!;
                }
                for (let frame = copiedFrames; frame < outCh.length; frame++) {
                    outCh[frame] = 0;
                }
            }
        }
    }

    _holdoverFrames(inst: ProofChamberInstance): number {
        if (Math.abs(this._modDepth) > 0 || this._algorithm === 6) {
            return ALWAYS_ACTIVE_HOLDOVER;
        }
        return inst.get_latency() + Math.ceil(Math.max(1, sampleRate) * 0.6);
    }

    _processActiveBlock(
        inst: ProofChamberInstance,
        leftIn: Float32Array | undefined,
        rightIn: Float32Array | undefined,
        out0: Float32Array,
        out1: Float32Array,
        frames: number
    ): void {
        this._applyParamAutomation(this._clock.frame);
        const holdoverFrames = this._holdoverFrames(inst);
        const inputSilent = isBlockSilent(leftIn, rightIn, frames);
        if (this._restGate.shouldSkip(holdoverFrames, inputSilent)) {
            out0.fill(0);
            out1.fill(0);
            return;
        }

        const leftPtr = inst.get_left_ptr();
        const rightPtr = inst.get_right_ptr();
        const inputMemory = this._memory?.buffer;
        if (!inputMemory) {
            return;
        }
        const leftView = this._leftView.get(inputMemory, leftPtr, frames);
        const rightView = this._rightView.get(inputMemory, rightPtr, frames);
        if (leftIn && rightIn) {
            for (let frame = 0; frame < frames; frame++) {
                leftView[frame] = leftIn[frame]!;
                rightView[frame] = rightIn[frame]!;
            }
        } else {
            leftView.fill(0);
            rightView.fill(0);
        }

        inst.process(frames);

        // Re-read the live buffer after process(): Rust-side allocation can
        // grow memory mid-call and detach the input views.
        const outputMemory = this._memory?.buffer ?? inputMemory;
        out0.set(this._leftView.get(outputMemory, leftPtr, frames));
        out1.set(this._rightView.get(outputMemory, rightPtr, frames));

        const outputQuiet = isOutputQuiet(out0, out1, frames);
        this._restGate.recordProcessed(holdoverFrames, inputSilent && outputQuiet, frames);
    }

    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
        advanceWorkletFrameClock(this._clock, currentFrame, WORKLET_RENDER_QUANTUM_FRAMES);
        const input = inputs[0];
        const output = outputs[0];

        if (!this._ready || this._bypassed || this._faulted) {
            this._passthrough(input, output);
            return true;
        }

        // A disconnected upstream has no channels but the reverb still needs
        // silent frames to render its tail. A malformed nonempty input remains ignored.
        const leftIn = input?.[0];
        const disconnected = !input || input.length === 0;
        if ((!leftIn && !disconnected) || !output || output.length < 2) {
            return true;
        }
        this._processReadyBlock(input, output, leftIn);
        return true;
    }

    _processReadyBlock(
        input: Float32Array[] | undefined,
        output: Float32Array[],
        leftIn: Float32Array | undefined
    ): void {
        const rightIn = input?.[1] ?? leftIn;
        const out0 = output[0];
        const out1 = output[1];
        if (!out0 || !out1) {
            return;
        }
        const frames = leftIn?.length ?? out0.length;
        if (frames === 0) {
            return;
        }

        if (hasInvalidSpan(frames, rightIn, out0, out1)) {
            this._faulted = true;
            this._passthrough(input, output);
            reportProcessFault(this.port, this._processFault, this._clock.frame, 'invalid-span');
            return;
        }

        try {
            const inst = this._instance;
            if (!inst) {
                return;
            }
            this._processActiveBlock(inst, leftIn, rightIn, out0, out1, frames);
        } catch {
            this._faulted = true;
            reportProcessFault(this.port, this._processFault, this._clock.frame, 'process-failed');
            this._passthrough(input, output);
        }
    }
}

registerProcessor('proof-chamber-processor', ProofChamberProcessor);
