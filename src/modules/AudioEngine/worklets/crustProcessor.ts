/**
 * AudioWorkletProcessor for the Crust true-peak limiter.
 *
 * Same shape as `glutenProcessor.ts`: the generated wasm-bindgen bindings via
 * `initSync`, cached linear-memory views, and a seqlock-published telemetry
 * slot. Effect processor — reads `inputs[0]`, writes `outputs[0]`.
 */

import {
    advanceWorkletFrameClock,
    createWorkletFrameClock,
    WORKLET_RENDER_QUANTUM_FRAMES,
} from '#/infra/audioWorklet/workletFrameClock';

import {
    CRUST_OFFLINE_AUTOMATION_READY,
    isValidCrustOfflineSchedule,
    type CrustOfflineSegment,
} from '../models/CrustOfflineAutomation';
import {
    applyCrustParam,
    CRUST_RUNTIME_PARAMETER_COUNT,
    isCrustRuntimeParameterId,
} from '../models/CrustRuntimeControl';
import { createLatencyReport, isLatencyReportRequest } from '../models/OfflineLatencyReport';
import { SET_FALLBACK_PARAM_COMMAND } from '../models/RuntimeDeviceControl';
import { resolveProcessorWasmModule } from '../transformers/resolveProcessorWasmModule';
import { initSync, CrustInstance } from '../wasm/daw_dsp.js';

import {
    ALWAYS_ACTIVE_HOLDOVER,
    CrustRestTracker,
    EffectRestGate,
    fillSilentChannels,
    isBlockSilent,
    isOutputQuiet,
} from './effectRestGate';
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

type UnknownRecord = Record<string, unknown>;

const MAX_ID_LENGTH = 128;
const SILENCE_DB = -100;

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

type AutomationInstance = CrustInstance & {
    get_sat_mix_automation_ptr(): number;
    process_with_sat_mix_automation(blockSize: number, firstActiveOffset: number): number;
};

function supportsAutomation(instance: CrustInstance, abiAvailable: boolean): instance is AutomationInstance {
    return (
        abiAvailable &&
        typeof Reflect.get(instance, 'get_sat_mix_automation_ptr') === 'function' &&
        typeof Reflect.get(instance, 'process_with_sat_mix_automation') === 'function'
    );
}

class CrustProcessor extends AudioWorkletProcessor {
    _instance: CrustInstance | null = null;
    _offline = false;
    _horizon: number | null = null;
    _generation: number | null = null;
    _renderStarted = false;
    _segments: readonly CrustOfflineSegment[] | null = null;
    _segmentIndex = 0;
    _automationView = new WasmView();
    _automationInstance: AutomationInstance | null = null;
    _automationPtr = 0;
    _memory: WebAssembly.Memory | null = null;
    _automationAbiAvailable = false;
    _ready = false;
    _clock = createWorkletFrameClock();
    _faulted = false;
    _processFault = createProcessFault();
    _meterCounter = 0;
    _sabView: Float32Array | null = null;
    /** Int32 view over the same slot bytes — carries the seqlock counter. */
    _sabSeqView: Int32Array | null = null;
    _restGate = new EffectRestGate();
    _restTracker = new CrustRestTracker();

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
    // Cached WASM linear-memory views, reused across render quanta so process()
    // performs no per-block Float32Array allocation; each revalidates on a
    // memory.grow() buffer-identity change. See wasmView.ts.
    _inLeftView = new WasmView();
    _inRightView = new WasmView();
    _outLeftView = new WasmView();
    _outRightView = new WasmView();

    constructor(...args: unknown[]) {
        super();
        let wasmModule = resolveProcessorWasmModule(args[0]);
        const options = isRecord(args[0]) && isRecord(args[0].processorOptions) ? args[0].processorOptions : null;
        if (
            options?.offline === true &&
            isNonNegativeSafeInteger(options.horizon) &&
            isPositiveSafeInteger(options.workletGeneration)
        ) {
            this._offline = true;
            this._horizon = options.horizon;
            this._generation = options.workletGeneration;
        }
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
                        throw new TypeError('CrustProcessor requires a compiled WASM module');
                    }
                    this._initWasm(wasmModule);
                    wasmModule = null;
                } else {
                    this._dispatchNonInitMessage(msg);
                }
            } catch (error) {
                // A throw at the wasm boundary may leave the instance trapped,
                // and a trap carries no message, so it cannot be told apart
                // from a recoverable error. Fault the processor rather than let
                // it keep accepting work.
                console.error('CrustProcessor error:', error);
                this._faulted = true;
                this.port.postMessage({
                    type: 'error',
                    message: error instanceof Error ? error.message : String(error),
                });
            }
        };
    }

    _dispatchNonInitMessage(message: UnknownRecord): void {
        if (message.type === 'admit-crust-offline-automation') {
            if (this._offline) {
                this._admitAutomation(message);
            }
            return;
        }
        if (
            message.type === INIT_SAB_MESSAGE_TYPE &&
            message.sab instanceof SharedArrayBuffer &&
            isNonNegativeSafeInteger(message.byteOffset)
        ) {
            this._sabView = new Float32Array(message.sab, message.byteOffset, 32);
            this._sabSeqView = new Int32Array(message.sab, message.byteOffset, 32);
            return;
        }
        if (isLatencyReportRequest(message)) {
            this._reportLatency();
            return;
        }
        if (this._initializeFallbackControl(message)) {
            return;
        }
        this._handleFallbackControl(message);
    }

    _readAutomationSegments(value: unknown): CrustOfflineSegment[] {
        if (!Array.isArray(value)) {
            throw new TypeError('Crust offline automation admission refused');
        }
        const segments: CrustOfflineSegment[] = [];
        for (const item of value) {
            if (!isRecord(item) || !this._validSegmentShape(item)) {
                throw new Error('Invalid Crust offline automation segment');
            }
            const { startFrame, endFrame, startValue, endValue } = item;
            if (
                typeof startFrame !== 'number' ||
                typeof endFrame !== 'number' ||
                typeof startValue !== 'number' ||
                typeof endValue !== 'number'
            ) {
                throw new TypeError('Invalid Crust offline automation segment');
            }
            segments.push({ startFrame, endFrame, startValue, endValue });
        }
        return segments;
    }

    _validSegmentShape(item: UnknownRecord): boolean {
        if (hasOnlyKeys(item, ['startFrame', 'endFrame', 'startValue', 'endValue'])) {
            return true;
        }
        return (
            hasOnlyKeys(item, ['startFrame', 'endFrame', 'startValue', 'endValue', 'restatesSeed']) &&
            item.restatesSeed === true
        );
    }

    _validAutomationEnvelope(message: UnknownRecord): boolean {
        return (
            hasOnlyKeys(message, ['type', 'schemaVersion', 'workletGeneration', 'parameter', 'horizon', 'segments']) &&
            message.schemaVersion === 1 &&
            message.workletGeneration === this._generation &&
            message.parameter === 'satMix' &&
            message.horizon === this._horizon
        );
    }

    _admitAutomation(message: UnknownRecord): void {
        if (!this._offline || this._renderStarted || this._segments !== null || !this._ready || this._faulted) {
            throw new Error('Crust offline automation admission refused');
        }
        const instance = this._instance;
        const memory = this._memory;
        const horizon = this._horizon;
        if (
            !instance ||
            !memory ||
            horizon === null ||
            !supportsAutomation(instance, this._automationAbiAvailable) ||
            !this._validAutomationEnvelope(message)
        ) {
            throw new Error('Crust offline automation admission refused');
        }
        const segments = this._readAutomationSegments(message.segments);
        if (!isValidCrustOfflineSchedule(segments, horizon)) {
            throw new Error('Invalid Crust offline automation schedule');
        }
        const ptr = instance.get_sat_mix_automation_ptr();
        this._automationView.get(memory.buffer, ptr, 4096);
        this._automationInstance = instance;
        this._automationPtr = ptr;
        this._segments = segments;
        this._restGate.wake();
        this.port.postMessage({ type: CRUST_OFFLINE_AUTOMATION_READY });
    }

    _stampAutomation(buffer: Float32Array, frame: number, frames: number): number {
        const segments = this._segments;
        if (!segments) {
            return frames;
        }
        let first = frames;
        let index = this._segmentIndex;
        for (let offset = 0; offset < frames; offset++) {
            const at = frame + offset;
            let next = segments[index + 1];
            while (next && next.startFrame <= at) {
                index++;
                next = segments[index + 1];
            }
            const segment = segments[index];
            if (!segment) {
                throw new Error('Crust automation segment unavailable');
            }
            if (at < segment.startFrame) {
                continue;
            }
            if (first === frames) {
                first = offset;
            }
            const duration = segment.endFrame - segment.startFrame;
            const fraction = duration === 0 ? 1 : Math.min(1, (at - segment.startFrame) / duration);
            buffer[offset] = segment.startValue + (segment.endValue - segment.startValue) * fraction;
        }
        this._segmentIndex = index;
        return first;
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
            message.target.deviceType !== 'crust' ||
            !Array.isArray(message.target.parameterIds) ||
            message.target.parameterIds.length !== CRUST_RUNTIME_PARAMETER_COUNT ||
            !message.target.parameterIds.every(isCrustRuntimeParameterId) ||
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
            message.target.deviceType !== 'crust' ||
            !isCrustRuntimeParameterId(message.target.parameterId) ||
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
            message.target.deviceType !== target.deviceType ||
            !target.parameterIds.includes(message.target.parameterId)
        ) {
            return;
        }
        this._lastFallbackControlSequence = message.correlation.controlSequence;
        this._applyFallbackControl(message.target.parameterId, message.value);
    }

    _applyFallbackControl(parameterId: string, value: number): void {
        if (!this._instance || this._faulted) {
            return;
        }
        this._restGate.wake();
        this._restTracker.updateParam(parameterId, value);
        // The look-ahead, true-peak switch and ceiling can move the delay line,
        // so latency is re-read after every accepted control.
        const oldLatency = this._instance.get_latency_samples();
        // `applyCrustParam` names the parameter from `CRUST_DSP_PARAM_NAMES`,
        // the table the native body reads too (`CrustBody::set_param`), so a strip
        // that moves between the two runtimes addresses one limiter.
        applyCrustParam(this._instance, parameterId, value);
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
        this._automationAbiAvailable =
            typeof Reflect.get(wasmExports, 'crustinstance_get_sat_mix_automation_ptr') === 'function' &&
            typeof Reflect.get(wasmExports, 'crustinstance_process_with_sat_mix_automation') === 'function';
        this._instance = new CrustInstance(sampleRate);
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

    _processBlock(instance: CrustInstance, memory: ArrayBufferLike, frames: number): number {
        const segments = this._segments;
        if (segments === null) {
            return instance.process(frames);
        }
        const firstSegment = segments[0];
        if (!firstSegment) {
            throw new Error('Crust automation segment unavailable');
        }
        if (this._clock.frame + frames <= firstSegment.startFrame) {
            return instance.process(frames);
        }
        const automation = this._automationInstance;
        if (!automation || frames > 4096) {
            throw new Error('Crust automation ABI unavailable');
        }
        const values = this._automationView.get(memory, this._automationPtr, 4096);
        const first = this._stampAutomation(values, this._clock.frame, frames);
        return automation.process_with_sat_mix_automation(frames, first);
    }

    _holdoverFrames(frames: number): number {
        const firstSegment = this._segments?.[0];
        if (firstSegment && this._clock.frame + frames > firstSegment.startFrame) {
            return ALWAYS_ACTIVE_HOLDOVER;
        }
        return this._restTracker.holdoverFrames(sampleRate);
    }

    _publishMeters(inst: CrustInstance, enteredRest: boolean): void {
        this._meterCounter++;
        if (!enteredRest && this._meterCounter < 8) {
            return;
        }
        this._meterCounter = 0;
        if (!this._sabView) {
            return;
        }
        // Seqlock publish: counter odd, the field stores, counter
        // even. A main-thread poll that lands inside this window
        // retries instead of consuming a snapshot torn across two
        // meter blocks.
        beginTelemetryPublish(this._sabSeqView);
        if (enteredRest) {
            this._sabView[0] = 0;
            this._sabView[1] = SILENCE_DB;
            this._sabView[2] = SILENCE_DB;
            this._sabView[4] = SILENCE_DB;
            this._sabView[5] = SILENCE_DB;
        } else {
            this._sabView[0] = inst.get_gr_db();
            this._sabView[1] = inst.get_input_db();
            this._sabView[2] = inst.get_output_db();
            this._sabView[4] = inst.get_lufs_short_term();
            this._sabView[5] = inst.get_lufs_momentary();
        }
        this._sabView[3] = inst.get_lufs_integrated();
        this._sabView[6] = inst.get_lra();
        this._sabView[7] = inst.get_true_peak_max();
        this._sabView[8] = inst.get_true_peak_exceeded();
        this._sabView[9] = inst.get_latency_samples();
        endTelemetryPublish(this._sabSeqView);
    }

    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
        this._renderStarted = true;
        advanceWorkletFrameClock(this._clock, currentFrame, WORKLET_RENDER_QUANTUM_FRAMES);
        if (!this._ready || this._faulted) {
            return true;
        }

        const input = inputs[0];
        const output = outputs[0];
        if (!input || input.length === 0 || !output || output.length < 2) {
            return true;
        }

        const in0 = input[0];
        const out0 = output[0];
        if (!in0 || !out0) {
            return true;
        }
        const frames = out0.length;
        const in1 = input[1] ?? in0;
        const inputSilent = isBlockSilent(in0, in1, frames);
        const holdover = this._holdoverFrames(frames);
        if (this._restGate.shouldSkip(holdover, inputSilent)) {
            fillSilentChannels(output);
            return true;
        }

        try {
            const inst = this._instance;
            const mem = this._memory?.buffer;
            if (!inst || !mem) {
                return true;
            }

            const inLeftPtr = inst.get_input_left_ptr();
            const inRightPtr = inst.get_input_right_ptr();
            this._inLeftView.get(mem, inLeftPtr, frames).set(in0);
            this._inRightView.get(mem, inRightPtr, frames).set(in1);

            const outLeftPtr = this._processBlock(inst, mem, frames);
            const outRightPtr = inst.get_right_ptr();

            // Re-read the live buffer AFTER process(): a Rust-side allocation
            // can grow the linear memory mid-call and detach the buffer inputs
            // were written into, so output views must map the post-grow buffer.
            const outMem = this._memory?.buffer ?? mem;

            out0.set(this._outLeftView.get(outMem, outLeftPtr, frames));
            const out1 = output[1];
            if (out1) {
                out1.set(this._outRightView.get(outMem, outRightPtr, frames));
            }

            const outputQuiet = isOutputQuiet(out0, out1 ?? out0, frames);
            const enteredRest = this._restGate.recordProcessed(holdover, inputSilent && outputQuiet, frames);
            this._publishMeters(inst, enteredRest);
        } catch {
            this._faulted = true;
            reportProcessFault(this.port, this._processFault, this._clock.frame, 'process-failed');
            this._passthrough(input, output);
        }

        return true;
    }
}

registerProcessor('crust-processor', CrustProcessor);
