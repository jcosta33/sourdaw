/**
 * AudioWorkletProcessor for the Bacteria creative multi-effects framework.
 *
 * Uses the generated wasm-bindgen JS bindings (daw_dsp.js) via initSync so all
 * WASM memory management is handled by the generated glue — no manual malloc/free.
 *
 * Effect processor: reads from inputs[0], writes to outputs[0].
 */

import {
    advanceWorkletFrameClock,
    createWorkletFrameClock,
    nextWorkletFrame,
    WORKLET_RENDER_QUANTUM_FRAMES,
} from '#/infra/audioWorklet/workletFrameClock';

import { applyBacteriaParam } from '../models/BacteriaRuntimeControl';
import { createLatencyReport, isLatencyReportRequest } from '../models/OfflineLatencyReport';
import { SET_FALLBACK_PARAM_COMMAND } from '../models/RuntimeDeviceControl';
import { resolveProcessorWasmModule } from '../transformers/resolveProcessorWasmModule';
import { BacteriaInstance, initSync } from '../wasm/daw_dsp.js';

import { beginTelemetryPublish, endTelemetryPublish } from './telemetrySeqlock';
import { WasmView } from './wasmView';
import { createProcessFault, reportProcessFault } from './workletProcessFault';

/**
 * Port message discriminants restated for the isolated worklet realm: the
 * worklet cannot import app-side code, and parity tests pin them equal to the
 * main-thread values.
 */
export const INIT_SAB_MESSAGE_TYPE = 'init-sab';
export const LATENCY_CHANGED_MESSAGE_TYPE = 'latency-changed';

type UnknownRecord = Record<string, unknown>;
type ScheduledControl = {
    parameterId: string;
    value: number;
    targetFrame: number;
    deadlineFrame: number;
    controlSequence: number;
};
type WorkletModAssignment = { sourceId: number; targetParam: number; amount: number };
const MAX_PENDING_FALLBACK_CONTROLS = 32;
const MAX_ID_LENGTH = 128;
/**
 * The assignment-table bounds the wasm instance itself enforces, mirrored here
 * so an out-of-range table is rejected whole at the message boundary instead of
 * being half-applied by `add_mod_assignment`'s per-entry rejections.
 */
const MOD_SOURCE_COUNT = 16;
const MOD_TARGET_COUNT = 112;
const MAX_MOD_ASSIGNMENTS = 64;
function isRecord(value: unknown): value is UnknownRecord {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function hasOnlyKeys(value: UnknownRecord, keys: readonly string[]): boolean {
    const actual = Object.keys(value);
    return actual.length === keys.length && actual.every((key) => keys.includes(key));
}
function isBoundedId(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH;
}
function isPositiveSafeInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
function isNonNegativeSafeInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Parse one whole replacement table for the engine's modulation matrix, or
 * `null` when anything is out of shape. All-or-nothing: a table that is
 * replaced by clear-then-re-add must never leave a caller's mistake half
 * applied, and `add_mod_assignment` silently drops only the entries it
 * rejects.
 */
function parseModAssignments(value: unknown): WorkletModAssignment[] | null {
    if (!Array.isArray(value) || value.length > MAX_MOD_ASSIGNMENTS) {
        return null;
    }
    const assignments: WorkletModAssignment[] = [];
    for (const entry of value) {
        if (!isRecord(entry) || !hasOnlyKeys(entry, ['sourceId', 'targetParam', 'amount'])) {
            return null;
        }
        const { sourceId, targetParam, amount } = entry;
        if (
            !isNonNegativeSafeInteger(sourceId) ||
            sourceId >= MOD_SOURCE_COUNT ||
            !isNonNegativeSafeInteger(targetParam) ||
            targetParam >= MOD_TARGET_COUNT ||
            typeof amount !== 'number' ||
            !Number.isFinite(amount)
        ) {
            return null;
        }
        assignments.push({ sourceId, targetParam, amount });
    }
    return assignments;
}

class BacteriaProcessor extends AudioWorkletProcessor {
    _instance: BacteriaInstance | null = null;
    _memory: WebAssembly.Memory | null = null;
    _ready = false;
    _clock = createWorkletFrameClock();
    _faulted = false;
    _processFault = createProcessFault();
    _meterCounter = 0;
    /** Set from the start: a slot nothing has written yet would read as 0 dB, which is full level. */
    _owesSilentReading = true;
    _sabView: Float32Array | null = null;
    /** Int32 view over the same slot bytes — carries the seqlock counter (RT-2). */
    _sabSeqView: Int32Array | null = null;
    _fallbackControlGeneration: number | null = null;
    _fallbackControlTarget: {
        trackId: string;
        deviceId: string;
        deviceType: string;
        parameterIds: readonly string[];
    } | null = null;
    _lastFallbackControlSequence = 0;
    _pendingFallbackControls: Array<ScheduledControl | null> = Array.from(
        { length: MAX_PENDING_FALLBACK_CONTROLS },
        () => null
    );
    _pendingFallbackControlCount = 0;
    // Cached WASM linear-memory views — reused across render quanta so process()
    // performs no per-block Float32Array allocation (audit RT-1); each revalidates
    // on a memory.grow() buffer-identity change (audit RT-7). See wasmView.ts.
    _inLeftView = new WasmView();
    _inRightView = new WasmView();
    _outLeftView = new WasmView();
    _outRightView = new WasmView();
    _bandLevelsView = new WasmView();

    constructor(...args: unknown[]) {
        super();
        const options = args[0];
        const processorOptions =
            isRecord(options) && isRecord(options.processorOptions) ? options.processorOptions : null;
        const correctedLinearCrossover = processorOptions?.correctedLinearCrossover === true;
        let wasmModule = resolveProcessorWasmModule(options);
        this.port.onmessage = (event: MessageEvent<unknown>) => {
            const msg = event.data;
            try {
                if (!isRecord(msg)) {
                    return;
                }
                if (msg.type === 'init') {
                    if (this._ready) {
                        return;
                    }
                    if (!wasmModule) {
                        throw new TypeError('BacteriaProcessor requires a compiled WASM module');
                    }
                    this._initWasm(wasmModule, correctedLinearCrossover);
                    wasmModule = null;
                } else if (msg.type === 'reset' && this._instance !== null && !this._faulted) {
                    this._instance.reset();
                } else if (
                    msg.type === INIT_SAB_MESSAGE_TYPE &&
                    msg.sab instanceof SharedArrayBuffer &&
                    isNonNegativeSafeInteger(msg.byteOffset)
                ) {
                    this._sabView = new Float32Array(msg.sab, msg.byteOffset, 32);
                    this._sabSeqView = new Int32Array(msg.sab, msg.byteOffset, 32);
                } else if (msg.type === 'set-mod-assignments') {
                    this._setModAssignments(msg);
                } else if (isLatencyReportRequest(msg)) {
                    this._reportLatency();
                } else if (this._initializeFallbackControl(msg)) {
                    return;
                } else {
                    this._handleFallbackControl(msg);
                }
            } catch (error) {
                // Same policy as the process() catch below. A throw at the wasm
                // boundary may leave the instance trapped, and a trap carries no
                // message, so it cannot be told apart from a recoverable error.
                // Report it and stop taking work; a worklet console reaches nobody.
                console.error('BacteriaProcessor error:', error);
                this._faulted = true;
                this.port.postMessage({
                    type: 'error',
                    message: error instanceof Error ? error.message : String(error),
                });
            }
        };
    }

    _initializeFallbackControl(message: UnknownRecord): boolean {
        if (
            this._fallbackControlGeneration !== null ||
            !hasOnlyKeys(message, ['schemaVersion', 'command', 'target', 'correlation']) ||
            message.schemaVersion !== 1 ||
            message.command !== 'initialize-fallback-control' ||
            !isRecord(message.target) ||
            !hasOnlyKeys(message.target, ['trackId', 'deviceId', 'deviceType', 'parameterIds']) ||
            !isBoundedId(message.target.trackId) ||
            !isBoundedId(message.target.deviceId) ||
            !isBoundedId(message.target.deviceType) ||
            !Array.isArray(message.target.parameterIds) ||
            !message.target.parameterIds.every(isBoundedId) ||
            new Set(message.target.parameterIds).size !== message.target.parameterIds.length ||
            !isRecord(message.correlation) ||
            !hasOnlyKeys(message.correlation, ['workletGeneration']) ||
            !isPositiveSafeInteger(message.correlation.workletGeneration)
        ) {
            return false;
        }
        this._fallbackControlTarget = Object.freeze({
            trackId: message.target.trackId,
            deviceId: message.target.deviceId,
            deviceType: message.target.deviceType,
            parameterIds: Object.freeze([...message.target.parameterIds]),
        });
        this._fallbackControlGeneration = message.correlation.workletGeneration;
        this._lastFallbackControlSequence = 0;
        this._pendingFallbackControls.fill(null);
        this._pendingFallbackControlCount = 0;
        return true;
    }

    _handleFallbackControl(message: UnknownRecord): boolean {
        if (message.command !== SET_FALLBACK_PARAM_COMMAND) {
            return false;
        }
        if (
            !hasOnlyKeys(message, ['schemaVersion', 'command', 'target', 'value', 'correlation', 'scheduling']) ||
            message.schemaVersion !== 1 ||
            !isRecord(message.target) ||
            !hasOnlyKeys(message.target, ['trackId', 'deviceId', 'deviceType', 'parameterId']) ||
            !isBoundedId(message.target.trackId) ||
            !isBoundedId(message.target.deviceId) ||
            !isBoundedId(message.target.deviceType) ||
            !isBoundedId(message.target.parameterId) ||
            typeof message.value !== 'number' ||
            !Number.isFinite(message.value) ||
            !isRecord(message.correlation) ||
            !hasOnlyKeys(message.correlation, ['workletGeneration', 'controlSequence']) ||
            !isPositiveSafeInteger(message.correlation.workletGeneration) ||
            !isPositiveSafeInteger(message.correlation.controlSequence) ||
            !isRecord(message.scheduling) ||
            !hasOnlyKeys(message.scheduling, ['targetFrame', 'deadlineFrame'])
        ) {
            return true;
        }
        const target = this._fallbackControlTarget;
        if (
            !target ||
            this._fallbackControlGeneration === null ||
            message.correlation.workletGeneration !== this._fallbackControlGeneration ||
            message.correlation.controlSequence <= this._lastFallbackControlSequence ||
            message.target.trackId !== target.trackId ||
            message.target.deviceId !== target.deviceId ||
            message.target.deviceType !== target.deviceType ||
            !target.parameterIds.includes(message.target.parameterId)
        ) {
            return true;
        }
        const { targetFrame, deadlineFrame } = message.scheduling;
        const immediate = targetFrame === null && deadlineFrame === null;
        const scheduled = isNonNegativeSafeInteger(targetFrame) && isNonNegativeSafeInteger(deadlineFrame);
        if (!immediate && (!scheduled || targetFrame > deadlineFrame)) {
            return true;
        }
        const nextFrame = nextWorkletFrame(this._clock, currentFrame);
        if (scheduled && nextFrame < targetFrame) {
            if (
                !this._enqueueScheduledFallbackControl({
                    parameterId: message.target.parameterId,
                    value: message.value,
                    targetFrame,
                    deadlineFrame,
                    controlSequence: message.correlation.controlSequence,
                })
            ) {
                return true;
            }
            this._lastFallbackControlSequence = message.correlation.controlSequence;
            return true;
        }
        this._lastFallbackControlSequence = message.correlation.controlSequence;
        if (scheduled && nextFrame > deadlineFrame) {
            return true;
        }
        this._applyFallbackControl(message.target.parameterId, message.value, true);
        return true;
    }

    _enqueueScheduledFallbackControl(control: ScheduledControl): boolean {
        if (this._pendingFallbackControlCount === MAX_PENDING_FALLBACK_CONTROLS) {
            this.port.postMessage({
                type: 'fallback-control-rejected',
                reason: 'queue-full',
                controlSequence: control.controlSequence,
            });
            return false;
        }
        let insertAt = 0;
        while (insertAt < this._pendingFallbackControlCount) {
            const pending = this._pendingFallbackControls[insertAt];
            if (
                !pending ||
                pending.targetFrame > control.targetFrame ||
                (pending.targetFrame === control.targetFrame && pending.controlSequence > control.controlSequence)
            ) {
                break;
            }
            insertAt++;
        }
        for (let index = this._pendingFallbackControlCount; index > insertAt; index--) {
            this._pendingFallbackControls[index] = this._pendingFallbackControls[index - 1] ?? null;
        }
        this._pendingFallbackControls[insertAt] = control;
        this._pendingFallbackControlCount++;
        return true;
    }

    _shiftPendingFallbackControl(): void {
        for (let index = 1; index < this._pendingFallbackControlCount; index++) {
            this._pendingFallbackControls[index - 1] = this._pendingFallbackControls[index] ?? null;
        }
        this._pendingFallbackControlCount--;
        this._pendingFallbackControls[this._pendingFallbackControlCount] = null;
    }

    _applyFallbackControl(parameterId: string, value: number, reportLatency: boolean): void {
        if (!this._instance || this._faulted) {
            return;
        }
        const oldLatency = this._instance.get_latency_samples();
        applyBacteriaParam(this._instance, parameterId, value);
        const nextLatency = this._instance.get_latency_samples();
        if (reportLatency && nextLatency !== oldLatency) {
            this._owesSilentReading = true;
            this.port.postMessage({ type: LATENCY_CHANGED_MESSAGE_TYPE, latency: nextLatency });
        }
    }

    _reportLatency(): void {
        if (!this._instance || this._faulted) {
            this.port.postMessage(createLatencyReport(null));
            return;
        }
        this.port.postMessage(createLatencyReport(this._instance.get_latency_samples()));
    }

    _applyDueFallbackControls(): void {
        while (this._pendingFallbackControlCount > 0) {
            const pending = this._pendingFallbackControls[0];
            if (!pending || this._clock.frame < pending.targetFrame) {
                return;
            }
            this._shiftPendingFallbackControl();
            if (this._clock.frame <= pending.deadlineFrame) {
                this._applyFallbackControl(pending.parameterId, pending.value, false);
            }
        }
    }

    _initWasm(wasmModule: WebAssembly.Module, correctedLinearCrossover: boolean): void {
        const wasmExports = initSync({ module: wasmModule });
        this._memory = wasmExports.memory;
        if (correctedLinearCrossover) {
            this._instance = BacteriaInstance.with_corrected_linear_crossover(sampleRate);
        } else {
            this._instance = new BacteriaInstance(sampleRate);
        }
        this._ready = true;
        this.port.postMessage({ type: 'ready', latency: this._instance.get_latency_samples() });
    }

    /**
     * Replace the engine's whole modulation-assignment table.
     *
     * The table behind `add_mod_assignment` has no per-entry removal, so every
     * UI gesture that changes the routing — add, remove, undo, a patch load —
     * arrives as one replacement: clear, then re-add. An unparseable payload is
     * dropped whole, leaving the previous table sounding.
     */
    _setModAssignments(message: UnknownRecord): void {
        if (!this._instance || this._faulted) {
            return;
        }
        const assignments = parseModAssignments(message.assignments);
        if (!assignments) {
            return;
        }
        this._instance.clear_mod_assignments();
        for (const { sourceId, targetParam, amount } of assignments) {
            this._instance.add_mod_assignment(sourceId, targetParam, amount);
        }
    }

    _passthrough(input: Float32Array[], output: Float32Array[]): void {
        const in0 = input[0];
        const in1 = input[1] ?? in0;
        if (output[0] && in0) {
            output[0].set(in0);
        }
        if (output[1] && in1) {
            output[1].set(in1);
        }
    }

    /** Nothing feeds the device, so without this the panel would keep the last block's levels. */
    _publishSilentReading(): void {
        if (!this._owesSilentReading || !this._sabView) {
            return;
        }
        this._owesSilentReading = false;
        // The next reading starts over, so a returning signal cannot overwrite this one after a block.
        this._meterCounter = 0;
        beginTelemetryPublish(this._sabSeqView);
        // Input and output are in dB, the six band peaks are linear.
        this._sabView.fill(-100, 0, 2);
        this._sabView.fill(0, 3, 9);
        // A faulted engine must not be called into, so its last latency stays.
        if (this._instance && !this._faulted) {
            this._sabView[2] = this._instance.get_latency_samples();
        }
        endTelemetryPublish(this._sabSeqView);
    }

    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
        advanceWorkletFrameClock(this._clock, currentFrame, WORKLET_RENDER_QUANTUM_FRAMES);
        if (!this._ready) {
            return true;
        }

        const input = inputs[0];
        const output = outputs[0];
        if (!input || !output || output.length < 2) {
            return true;
        }

        const in0 = input[0];
        const in1 = input[1] ?? in0;
        const out0 = output[0];
        const out1 = output[1];
        if (!in0) {
            this._publishSilentReading();
            return true;
        }
        if (!out0) {
            return true;
        }
        this._owesSilentReading = true;
        if (this._faulted) {
            this._passthrough(input, output);
            return true;
        }
        const frames = out0.length;

        try {
            this._applyDueFallbackControls();
            const inst = this._instance;
            const mem = this._memory?.buffer;
            if (!inst || !mem) {
                return true;
            }

            const inLeftPtr = inst.get_input_left_ptr();
            const inRightPtr = inst.get_input_right_ptr();
            this._inLeftView.get(mem, inLeftPtr, frames).set(in0);
            this._inRightView.get(mem, inRightPtr, frames).set(in1 ?? in0);

            const outLeftPtr = inst.process(frames);
            const outRightPtr = inst.get_right_ptr();

            // Re-read the live buffer AFTER process(): a Rust-side allocation can
            // grow the linear memory mid-call and detach the buffer inputs were
            // written into, so every view read past this point (outputs and the
            // band-levels telemetry) must map the post-grow buffer (audit RT-7).
            // Steady state leaves the identity unchanged and reuses the cache.
            const outMem = this._memory?.buffer ?? mem;

            out0.set(this._outLeftView.get(outMem, outLeftPtr, frames));
            if (out1) {
                out1.set(this._outRightView.get(outMem, outRightPtr, frames));
            }

            this._meterCounter++;
            if (this._meterCounter >= 8) {
                this._meterCounter = 0;
                if (this._sabView) {
                    // Seqlock publish (audit RT-2): counter odd, the header floats
                    // plus the 6-band blit, counter even. Without the bracket a
                    // poll could mix bands from two blocks — the exact tear the
                    // slot layout documents.
                    beginTelemetryPublish(this._sabSeqView);
                    this._sabView[0] = inst.get_input_db();
                    this._sabView[1] = inst.get_output_db();
                    this._sabView[2] = inst.get_latency_samples();
                    // Blit the Rust engine's 6-element peak-level array directly into
                    // the SAB slot starting at index 3 (bandLevelsBase). Peak levels
                    // are linear amplitude; consumers convert to dB.
                    const bandPtr = inst.get_band_levels_ptr();
                    const bandView = this._bandLevelsView.get(outMem, bandPtr, 6);
                    this._sabView.set(bandView, 3);
                    endTelemetryPublish(this._sabSeqView);
                }
            }
        } catch {
            this._faulted = true;
            reportProcessFault(this.port, this._processFault, this._clock.frame, 'process-failed');
            this._passthrough(input, output);
        }

        return true;
    }
}

registerProcessor('bacteria-processor', BacteriaProcessor);
