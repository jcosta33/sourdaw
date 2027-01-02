/**
 * AudioWorkletProcessor for the Gluten bus compressor.
 *
 * Uses the generated wasm-bindgen JS bindings (daw_dsp.js) via initSync so all
 * WASM memory management is handled by the generated glue — no manual malloc/free.
 *
 * Effect processor: reads from inputs[0] (main) and inputs[1] (sidechain), writes to outputs[0].
 */

import {
    advanceWorkletFrameClock,
    createWorkletFrameClock,
    WORKLET_RENDER_QUANTUM_FRAMES,
} from '#/infra/audioWorklet/workletFrameClock';

import {
    applyGlutenParam,
    GLUTEN_RUNTIME_PARAMETER_COUNT,
    isGlutenRuntimeParameterId,
} from '../models/GlutenRuntimeControl';
import { createLatencyReport, isLatencyReportRequest } from '../models/OfflineLatencyReport';
import { SET_FALLBACK_PARAM_COMMAND } from '../models/RuntimeDeviceControl';
import { resolveProcessorWasmModule } from '../transformers/resolveProcessorWasmModule';
import { initSync, GlutenInstance } from '../wasm/daw_dsp.js';

import { EffectRestGate, GlutenRestTracker, isBlockSilent, isOutputQuiet } from './effectRestGate';
import { beginTelemetryPublish, endTelemetryPublish } from './telemetrySeqlock';
import { WasmView } from './wasmView';
import { createProcessFault, reportProcessFault } from './workletProcessFault';

/**
 * Port message discriminants, restated from the app-side owner
 * `src/infra/audioWorklet/workletPortMessages.ts` because this processor runs
 * in the isolated worklet realm and must not import app-side code; pinned
 * equal by `__tests__/workletPortMessageParity.spec.ts`.
 */
export const INIT_SAB_MESSAGE_TYPE = 'init-sab';
export const LATENCY_CHANGED_MESSAGE_TYPE = 'latency-changed';

/** The level the engine meters silence at (`SILENCE_DB` in `proof/metering.rs`). */
const SILENCE_DB = -100;

/**
 * The shortest stretch one meter reading covers. It assumes a screen that reads at least about 47 times a
 * second; a slower one may miss a reading.
 */
const MIN_READING_SECONDS = 0.021;

type UnknownRecord = Record<string, unknown>;
const MAX_ID_LENGTH = 128;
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

class GlutenProcessor extends AudioWorkletProcessor {
    _instance: GlutenInstance | null = null;
    _memory: WebAssembly.Memory | null = null;
    _ready = false;
    _clock = createWorkletFrameClock();
    _faulted = false;
    _processFault = createProcessFault();
    _meterCounter = 0;
    _blocksPerReading = Math.ceil((sampleRate * MIN_READING_SECONDS) / WORKLET_RENDER_QUANTUM_FRAMES);
    /** The highest levels and the deepest reduction since the last reading, so that no hit falls between two. */
    _heldInputDb = SILENCE_DB;
    _heldOutputDb = SILENCE_DB;
    _heldGrDb = 0;
    /** Input has been heard since the last silent reading, so the meters still have to fall. */
    _owesSilentReading = false;
    _sabView: Float32Array | null = null;
    /** Int32 view over the same slot bytes — carries the seqlock counter (RT-2). */
    _sabSeqView: Int32Array | null = null;
    _restGate = new EffectRestGate();
    _restTracker = new GlutenRestTracker();

    get isResting(): boolean {
        return this._restGate.isResting;
    }

    get restedBlocks(): number {
        return this._restGate.restedBlocks;
    }
    _fallbackControlGeneration: number | null = null;
    _fallbackControlTarget: {
        trackId: string;
        deviceId: string;
        deviceType: string;
        parameterIds: readonly string[];
    } | null = null;
    _lastFallbackControlSequence = 0;
    // Cached WASM linear-memory views — reused across render quanta so process()
    // performs no per-block Float32Array allocation (audit RT-1); each revalidates
    // on a memory.grow() buffer-identity change (audit RT-7). See wasmView.ts.
    _inLeftView = new WasmView();
    _inRightView = new WasmView();
    _scLeftView = new WasmView();
    _scRightView = new WasmView();
    _outLeftView = new WasmView();
    _outRightView = new WasmView();

    constructor(...args: unknown[]) {
        super();
        let wasmModule = resolveProcessorWasmModule(args[0]);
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
                        throw new TypeError('GlutenProcessor requires a compiled WASM module');
                    }
                    this._initWasm(wasmModule);
                    wasmModule = null;
                } else if (
                    msg.type === INIT_SAB_MESSAGE_TYPE &&
                    msg.sab instanceof SharedArrayBuffer &&
                    isNonNegativeSafeInteger(msg.byteOffset)
                ) {
                    this._sabView = new Float32Array(msg.sab, msg.byteOffset, 32);
                    this._sabSeqView = new Int32Array(msg.sab, msg.byteOffset, 32);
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
                // Reporting only while `!_ready` left a post-startup fault in a
                // worklet console, with the device still accepting work after.
                console.error('GlutenProcessor error:', error);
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
            message.target.deviceType !== 'gluten' ||
            !Array.isArray(message.target.parameterIds) ||
            message.target.parameterIds.length !== GLUTEN_RUNTIME_PARAMETER_COUNT ||
            !message.target.parameterIds.every(isGlutenRuntimeParameterId) ||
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
        return true;
    }

    _handleFallbackControl(message: UnknownRecord): void {
        if (
            !hasOnlyKeys(message, ['schemaVersion', 'command', 'target', 'value', 'correlation', 'scheduling']) ||
            message.schemaVersion !== 1 ||
            message.command !== SET_FALLBACK_PARAM_COMMAND ||
            !isRecord(message.target) ||
            !hasOnlyKeys(message.target, ['trackId', 'deviceId', 'deviceType', 'parameterId']) ||
            !isBoundedId(message.target.trackId) ||
            !isBoundedId(message.target.deviceId) ||
            message.target.deviceType !== 'gluten' ||
            !isGlutenRuntimeParameterId(message.target.parameterId) ||
            typeof message.value !== 'number' ||
            !Number.isFinite(message.value) ||
            !isRecord(message.correlation) ||
            !hasOnlyKeys(message.correlation, ['workletGeneration', 'controlSequence']) ||
            !isPositiveSafeInteger(message.correlation.workletGeneration) ||
            !isPositiveSafeInteger(message.correlation.controlSequence) ||
            !isRecord(message.scheduling) ||
            !hasOnlyKeys(message.scheduling, ['targetFrame', 'deadlineFrame']) ||
            message.scheduling.targetFrame !== null ||
            message.scheduling.deadlineFrame !== null
        ) {
            return;
        }
        const target = this._fallbackControlTarget;
        if (
            !target ||
            this._fallbackControlGeneration === null ||
            message.correlation.workletGeneration !== this._fallbackControlGeneration ||
            message.correlation.controlSequence <= this._lastFallbackControlSequence ||
            message.target.trackId !== target.trackId ||
            message.target.deviceId !== target.deviceId ||
            !target.parameterIds.includes(message.target.parameterId)
        ) {
            return;
        }
        this._lastFallbackControlSequence = message.correlation.controlSequence;
        if (!this._instance || this._faulted) {
            return;
        }
        this._restGate.wake();
        this._restTracker.updateParam(message.target.parameterId, message.value);
        const oldLatency = this._instance.get_latency_samples();
        applyGlutenParam(this._instance, message.target.parameterId, message.value);
        const newLatency = this._instance.get_latency_samples();
        if (newLatency !== oldLatency) {
            this.port.postMessage({ type: LATENCY_CHANGED_MESSAGE_TYPE, latency: newLatency });
        }
    }

    _reportLatency(): void {
        if (!this._instance || this._faulted) {
            this.port.postMessage(createLatencyReport(null));
            return;
        }
        this.port.postMessage(createLatencyReport(this._instance.get_latency_samples()));
    }

    _initWasm(wasmModule: WebAssembly.Module): void {
        const wasmExports = initSync({ module: wasmModule });
        this._memory = wasmExports.memory;
        this._instance = new GlutenInstance(sampleRate);
        this._ready = true;
        this.port.postMessage({ type: 'ready', latency: this._instance.get_latency_samples() });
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

    _resetHeldLevels(): void {
        this._heldInputDb = SILENCE_DB;
        this._heldOutputDb = SILENCE_DB;
        this._heldGrDb = 0;
    }

    _holdBlockLevels(inst: GlutenInstance): void {
        if (this._sabView) {
            this._heldGrDb = Math.min(this._heldGrDb, inst.get_gr_db());
            this._heldInputDb = Math.max(this._heldInputDb, inst.get_input_db());
            this._heldOutputDb = Math.max(this._heldOutputDb, inst.get_output_db());
        }
    }

    /**
     * Nothing feeds the device, so no block will be metered until something does. Without this the
     * panel would keep the last block's levels. Latency still holds, so its slot is left alone.
     */
    _publishSilentReading(): void {
        if (!this._owesSilentReading || !this._sabView) {
            return;
        }
        this._owesSilentReading = false;
        // The next reading starts over, so a returning signal cannot overwrite this one after a block.
        this._meterCounter = 0;
        this._resetHeldLevels();
        beginTelemetryPublish(this._sabSeqView);
        this._sabView[0] = 0;
        this._sabView[1] = SILENCE_DB;
        this._sabView[2] = SILENCE_DB;
        this._sabView[3] = 0;
        this._sabView[4] = 1;
        endTelemetryPublish(this._sabSeqView);
    }

    _isInputSilent(input: Float32Array[], scInput: Float32Array[] | undefined, frames: number): boolean {
        const mainSilent = isBlockSilent(input[0], input[1] ?? input[0], frames);
        const sc0 = scInput?.[0];
        const scSilent = sc0 && sc0.length > 0 ? isBlockSilent(sc0, scInput[1] ?? sc0, frames) : true;
        return mainSilent && scSilent;
    }

    _publishMeters(inst: GlutenInstance): void {
        this._meterCounter++;
        if (this._meterCounter < this._blocksPerReading) {
            return;
        }
        this._meterCounter = 0;
        if (this._sabView) {
            // Seqlock publish (audit RT-2): counter odd, six non-atomic
            // float stores, counter even. A main-thread poll that lands
            // inside this window retries instead of consuming a snapshot
            // torn across two meter blocks.
            beginTelemetryPublish(this._sabSeqView);
            this._sabView[0] = this._heldGrDb;
            this._sabView[1] = this._heldInputDb;
            this._sabView[2] = this._heldOutputDb;
            this._sabView[3] = inst.get_crest();
            this._sabView[4] = inst.get_phase_corr();
            this._sabView[5] = inst.get_latency_samples();
            endTelemetryPublish(this._sabSeqView);
        }
        this._resetHeldLevels();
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
        const out0 = output[0];
        if (!in0) {
            this._publishSilentReading();
            return true;
        }
        if (!out0) {
            return true;
        }
        if (this._faulted) {
            this._passthrough(input, output);
            return true;
        }
        const frames = out0.length;
        const scInput = inputs[1];
        const inputSilent = this._isInputSilent(input, scInput, frames);
        const holdover = this._restTracker.holdoverFrames(sampleRate);
        if (this._restGate.skipIfSilent(holdover, inputSilent, output)) {
            this._publishSilentReading();
            return true;
        }
        this._owesSilentReading = true;

        try {
            const inst = this._instance;
            const mem = this._memory?.buffer;
            if (!inst || !mem) {
                return true;
            }

            const inLeftPtr = inst.get_input_left_ptr();
            const inRightPtr = inst.get_input_right_ptr();
            this._inLeftView.get(mem, inLeftPtr, frames).set(in0);
            this._inRightView.get(mem, inRightPtr, frames).set(input[1] ?? in0);

            const scLeft = this._scLeftView.get(mem, inst.get_sc_left_ptr(), frames);
            const scRight = this._scRightView.get(mem, inst.get_sc_right_ptr(), frames);
            const sc0 = scInput?.[0];
            if (sc0 && sc0.length > 0) {
                scLeft.set(sc0);
                scRight.set(scInput[1] ?? sc0);
            } else {
                scLeft.fill(0);
                scRight.fill(0);
            }

            const outLeftPtr = inst.process(frames);
            const outRightPtr = inst.get_right_ptr();

            // Re-read the live buffer AFTER process(): a Rust-side allocation can
            // grow the linear memory mid-call and detach the buffer inputs were
            // written into, so output views must map the post-grow buffer (audit
            // RT-7). Reusing pre-call `mem` would hand back a detached, zero-length
            // view and silently emit stale samples; steady state reuses the cache.
            const outMem = this._memory?.buffer ?? mem;

            out0.set(this._outLeftView.get(outMem, outLeftPtr, frames));
            const out1 = output[1];
            if (out1) {
                out1.set(this._outRightView.get(outMem, outRightPtr, frames));
            }

            const outputQuiet = isOutputQuiet(out0, out1 ?? out0, frames);
            if (this._restGate.recordProcessed(holdover, inputSilent && outputQuiet, frames)) {
                this._publishSilentReading();
            } else {
                this._holdBlockLevels(inst);
                this._publishMeters(inst);
            }
        } catch {
            this._faulted = true;
            reportProcessFault(this.port, this._processFault, this._clock.frame, 'process-failed');
            this._passthrough(input, output);
        }

        return true;
    }
}

registerProcessor('gluten-processor', GlutenProcessor);
