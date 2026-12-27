/**
 * AudioWorkletProcessor for the Proof mastering suite.
 *
 * Uses the generated wasm-bindgen JS bindings (daw_dsp.js) via initSync so all
 * WASM memory management is handled by the generated glue — no manual malloc/free.
 *
 * Effect processor: reads inputs[0], writes outputs[0].
 * Handles the full mastering chain via WASM (EQ → Dynamics → Imager → Exciter → Limiter).
 * Writes metering data (LUFS, GR, correlation, tap levels) into a shared telemetry slot.
 */

import {
    advanceWorkletFrameClock,
    createWorkletFrameClock,
    WORKLET_RENDER_QUANTUM_FRAMES,
} from '#/infra/audioWorklet/workletFrameClock';

import { createLatencyReport, isLatencyReportRequest } from '../models/OfflineLatencyReport';
import {
    isProofAutomationParamId,
    isProofAutomationSegments,
    type ProofAutomationSegment,
} from '../models/ProofAutomationParams';
import {
    applyProofParam,
    isProofRuntimeParameterId,
    normalizeProofParameter,
    PROOF_RUNTIME_PARAMETER_COUNT,
} from '../models/ProofRuntimeControl';
import { SET_FALLBACK_PARAM_COMMAND } from '../models/RuntimeDeviceControl';
import { resolveProcessorWasmModule } from '../transformers/resolveProcessorWasmModule';
import { initSync, ProofInstance } from '../wasm/daw_dsp.js';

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

type ProofMsg =
    | { type: 'init' }
    | { type: typeof INIT_SAB_MESSAGE_TYPE; sab: SharedArrayBuffer; byteOffset: number }
    | { type: 'param'; name: string; value: number }
    | { type: 'paramAutomation'; paramId: number; segments: ProofAutomationSegment[] }
    | { type: 'reorder'; order: [number, number, number, number, number] }
    | { type: 'reset_integrated' };
type UnknownRecord = Record<string, unknown>;
const MAX_RUNTIME_ID_LENGTH = 128;

type ProofParamAutomationSchedule = {
    paramId: number;
    segments: ProofAutomationSegment[];
    segmentIndex: number;
    lastValue: number | undefined;
};

function proofAutomationValueAtFrame(segment: ProofAutomationSegment, frame: number): number {
    if (segment.endFrame <= segment.startFrame || frame >= segment.endFrame) {
        return segment.endValue;
    }
    if (frame === segment.startFrame) {
        return segment.startValue;
    }
    const fraction = (frame - segment.startFrame) / (segment.endFrame - segment.startFrame);
    return segment.startValue + (segment.endValue - segment.startValue) * fraction;
}

/**
 * Telemetry slot geometry, mirroring `engine/telemetryAllocator.ts`. The slot
 * is read as both `Float32Array` and `Int32Array`, so its start must carry
 * 4-byte alignment and the whole slot must sit inside the shared buffer.
 */
const TELEMETRY_SLOT_FLOATS = 32;
const TELEMETRY_SLOT_ALIGNMENT = Float32Array.BYTES_PER_ELEMENT;
const TELEMETRY_SLOT_BYTES = TELEMETRY_SLOT_FLOATS * TELEMETRY_SLOT_ALIGNMENT;

function isRecord(value: unknown): value is UnknownRecord {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * True when `value` carries exactly `keys` as own enumerable properties.
 *
 * `Object.keys(value).every(...)` allocated a fresh key array for every
 * inbound record, on the AudioWorklet thread — several per accepted control,
 * since each message is judged by four or five of these calls. `for…in` does
 * not: the engine keeps the enumeration order on the object's shape and reuses
 * it, and control traffic is the same handful of shapes over and over, so the
 * steady-state cost drops to zero arrays per message.
 *
 * What this does *not* buy is a constant bound against a hostile record. The
 * early exit stops the key *comparisons*, but a first-seen shape still has to
 * be enumerated once before the loop body runs, so a record carrying thousands
 * of properties still costs proportional work the first time that shape is
 * seen. Bounding that would mean refusing an oversized record before
 * enumerating it, which the structured-clone boundary gives no way to do.
 *
 * An inherited enumerable key is rejected rather than skipped, so a hostile
 * prototype cannot smuggle a key past the own-property check.
 */
function only(value: UnknownRecord, keys: readonly string[]): boolean {
    let matched = 0;
    for (const key in value) {
        if (!Object.hasOwn(value, key) || !keys.includes(key)) {
            return false;
        }
        matched += 1;
    }
    return matched === keys.length;
}

function positive(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
function boundedId(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= MAX_RUNTIME_ID_LENGTH;
}

/** Reorderable chain modules: EQ, Dynamics, Imager, Exciter, Limiter. */
const MODULE_COUNT = 5;
type ModuleOrder = [number, number, number, number, number];

/**
 * True when `value` is a genuine permutation of the chain module indices —
 * exactly `MODULE_COUNT` integer entries in `[0, MODULE_COUNT)` with no
 * duplicate and therefore no gap.
 *
 * Both halves matter and for different reasons. Reading `value[0]` off a
 * non-indexable `order` throws a `TypeError` before the call ever reaches
 * wasm, and that throw lands in the onmessage catch, which marks the processor
 * faulted for the rest of its life: one malformed message left the musician a
 * dead Proof device for the session. A duplicate index needs no throw to do
 * damage — it describes a chain with a module used twice and another dropped,
 * which is a corrupt processing order rather than a crash.
 *
 * The membership test is a bitmask rather than a `Set` or an `indexOf` scan:
 * it allocates nothing and exits on the first bad entry, which is what the
 * render thread needs.
 */
function isModuleOrder(value: unknown): value is ModuleOrder {
    if (!Array.isArray(value) || value.length !== MODULE_COUNT) {
        return false;
    }
    let seen = 0;
    for (const entry of value) {
        if (typeof entry !== 'number' || !Number.isInteger(entry) || entry < 0 || entry >= MODULE_COUNT) {
            return false;
        }
        const bit = 1 << entry;
        if ((seen & bit) !== 0) {
            return false;
        }
        seen |= bit;
    }
    return true;
}

function isForwardableValue(parameterId: string, value: unknown): value is number {
    return normalizeProofParameter(parameterId, value, 'live') !== null;
}

class ProofProcessor extends AudioWorkletProcessor {
    _instance: ProofInstance | null = null;
    _memory: WebAssembly.Memory | null = null;
    _ready = false;
    _clock = createWorkletFrameClock();
    _faulted = false;
    _processFault = createProcessFault();
    _meterCounter = 0;
    _sabView: Float32Array | null = null;
    _sabSeqView: Int32Array | null = null;
    _fallbackControlGeneration: number | null = null;
    _fallbackControlTarget: { trackId: string; deviceId: string; parameterIds: readonly string[] } | null = null;
    _lastFallbackControlSequence = 0;
    _paramAutomation: ProofParamAutomationSchedule[] = [];
    // Cached WASM linear-memory views — reused across render quanta so process()
    // performs no per-block Float32Array allocation (audit RT-1); each revalidates
    // on a memory.grow() buffer-identity change (audit RT-7). See wasmView.ts.
    _inLeftView = new WasmView();
    _inRightView = new WasmView();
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
                        throw new TypeError('ProofProcessor requires a compiled WASM module');
                    }
                    this._initWasm(wasmModule);
                    wasmModule = null;
                } else if (msg.type === INIT_SAB_MESSAGE_TYPE) {
                    this._initTelemetrySlot(msg.sab, msg.byteOffset);
                } else if (isLatencyReportRequest(msg)) {
                    this._reportLatency();
                } else if (this._initializeFallbackControl(msg)) {
                    return;
                } else if (this._instance !== null && !this._faulted) {
                    this._handleMessage(msg);
                }
            } catch (error) {
                // Same policy as the process() catch below. A throw at the wasm
                // boundary may leave the instance trapped, and a trap carries no
                // message, so it cannot be told apart from a recoverable error.
                // Reporting only while `!_ready` left a post-startup fault in a
                // worklet console, with the device still accepting work after.
                console.error('ProofProcessor error:', error);
                this._faulted = true;
                this.port.postMessage({
                    type: 'error',
                    message: error instanceof Error ? error.message : String(error),
                });
            }
        };
    }

    _reportLatency(): void {
        if (this._instance === null || this._faulted) {
            this.port.postMessage(createLatencyReport(null));
            return;
        }
        this.port.postMessage(createLatencyReport(this._instance.get_latency_samples()));
    }

    _initWasm(wasmModule: WebAssembly.Module): void {
        const wasmExports = initSync({ module: wasmModule });
        this._memory = wasmExports.memory;
        this._instance = new ProofInstance(sampleRate);
        this._ready = true;
        this.port.postMessage({ type: 'ready', latency: this._instance.get_latency_samples() });
    }

    /**
     * Map the telemetry slot that starts at `byteOffset` inside `sab`.
     *
     * A malformed slot description is ignored, never thrown on. `typeof
     * byteOffset === 'number'` was the whole guard, so a negative, fractional,
     * non-finite, misaligned or out-of-bounds offset made `new Float32Array`
     * throw into the onmessage catch — which marks the processor faulted for
     * the rest of its life. A bad initialization message must cost telemetry,
     * not the audio the device was passing perfectly well. Both views must fit
     * whole, so the offset is bounded by the buffer minus one complete slot.
     */
    _initTelemetrySlot(sab: unknown, byteOffset: unknown): void {
        if (
            !(sab instanceof SharedArrayBuffer) ||
            typeof byteOffset !== 'number' ||
            !Number.isSafeInteger(byteOffset) ||
            byteOffset < 0 ||
            byteOffset % TELEMETRY_SLOT_ALIGNMENT !== 0 ||
            byteOffset > sab.byteLength - TELEMETRY_SLOT_BYTES
        ) {
            return;
        }
        this._sabView = new Float32Array(sab, byteOffset, TELEMETRY_SLOT_FLOATS);
        // Int32 view over the same slot bytes for the seqlock counter.
        this._sabSeqView = new Int32Array(sab, byteOffset, TELEMETRY_SLOT_FLOATS);
    }

    _initializeFallbackControl(msg: UnknownRecord): boolean {
        if (
            this._fallbackControlGeneration !== null ||
            !only(msg, ['schemaVersion', 'command', 'target', 'correlation']) ||
            msg.schemaVersion !== 1 ||
            msg.command !== 'initialize-fallback-control' ||
            !isRecord(msg.target) ||
            !only(msg.target, ['trackId', 'deviceId', 'deviceType', 'parameterIds']) ||
            !boundedId(msg.target.trackId) ||
            !boundedId(msg.target.deviceId) ||
            msg.target.deviceType !== 'proof' ||
            !Array.isArray(msg.target.parameterIds) ||
            msg.target.parameterIds.length !== PROOF_RUNTIME_PARAMETER_COUNT ||
            !msg.target.parameterIds.every(isProofRuntimeParameterId) ||
            new Set(msg.target.parameterIds).size !== msg.target.parameterIds.length ||
            !isRecord(msg.correlation) ||
            !only(msg.correlation, ['workletGeneration']) ||
            !positive(msg.correlation.workletGeneration)
        ) {
            return false;
        }
        this._fallbackControlTarget = Object.freeze({
            trackId: msg.target.trackId,
            deviceId: msg.target.deviceId,
            parameterIds: Object.freeze([...msg.target.parameterIds]),
        });
        this._fallbackControlGeneration = msg.correlation.workletGeneration;
        return true;
    }

    _handleMessage(msg: UnknownRecord): void {
        const inst = this._instance;
        if (!inst) {
            return;
        }

        if (this._fallbackControlGeneration !== null) {
            const target = this._fallbackControlTarget;
            const correlation = isRecord(msg.correlation) ? msg.correlation : null;
            const order = isModuleOrder(msg.order) ? msg.order : null;
            const validIdentity = (command: unknown): boolean =>
                !!target &&
                isRecord(msg.target) &&
                only(msg.target, ['trackId', 'deviceId', 'deviceType']) &&
                boundedId(msg.target.trackId) &&
                boundedId(msg.target.deviceId) &&
                isRecord(msg.correlation) &&
                only(msg.correlation, ['workletGeneration', 'controlSequence']) &&
                isRecord(msg.scheduling) &&
                only(msg.scheduling, ['targetFrame', 'deadlineFrame']) &&
                msg.schemaVersion === 1 &&
                command === msg.command &&
                msg.target.trackId === target.trackId &&
                msg.target.deviceId === target.deviceId &&
                msg.target.deviceType === 'proof' &&
                correlation?.workletGeneration === this._fallbackControlGeneration &&
                positive(correlation.controlSequence) &&
                correlation.controlSequence > this._lastFallbackControlSequence &&
                msg.scheduling.targetFrame === null &&
                msg.scheduling.deadlineFrame === null;
            if (
                msg.command === 'reset-integrated' &&
                only(msg, ['schemaVersion', 'command', 'target', 'correlation', 'scheduling']) &&
                validIdentity('reset-integrated')
            ) {
                const controlSequence = correlation?.controlSequence;
                if (typeof controlSequence !== 'number') {
                    return;
                }
                this._lastFallbackControlSequence = controlSequence;
                inst.reset_integrated();
                return;
            }
            if (
                msg.command === 'reorder-modules' &&
                only(msg, ['schemaVersion', 'command', 'target', 'order', 'correlation', 'scheduling']) &&
                order &&
                validIdentity('reorder-modules')
            ) {
                const controlSequence = correlation?.controlSequence;
                if (typeof controlSequence !== 'number') {
                    return;
                }
                this._lastFallbackControlSequence = controlSequence;
                inst.reorder(order[0], order[1], order[2], order[3], order[4]);
                return;
            }
            if (
                !only(msg, ['schemaVersion', 'command', 'target', 'value', 'correlation', 'scheduling']) ||
                msg.schemaVersion !== 1 ||
                msg.command !== SET_FALLBACK_PARAM_COMMAND ||
                !isRecord(msg.target) ||
                !only(msg.target, ['trackId', 'deviceId', 'deviceType', 'parameterId']) ||
                !isProofRuntimeParameterId(msg.target.parameterId) ||
                !isForwardableValue(msg.target.parameterId, msg.value) ||
                !isRecord(msg.correlation) ||
                !only(msg.correlation, ['workletGeneration', 'controlSequence']) ||
                !positive(msg.correlation.workletGeneration) ||
                !positive(msg.correlation.controlSequence) ||
                !isRecord(msg.scheduling) ||
                !only(msg.scheduling, ['targetFrame', 'deadlineFrame']) ||
                msg.scheduling.targetFrame !== null ||
                msg.scheduling.deadlineFrame !== null
            ) {
                return;
            }
            if (
                !target ||
                msg.correlation.workletGeneration !== this._fallbackControlGeneration ||
                msg.correlation.controlSequence <= this._lastFallbackControlSequence ||
                msg.target.trackId !== target.trackId ||
                msg.target.deviceId !== target.deviceId ||
                msg.target.deviceType !== 'proof' ||
                !target.parameterIds.includes(msg.target.parameterId)
            ) {
                return;
            }
            this._lastFallbackControlSequence = msg.correlation.controlSequence;
            const oldLatency = inst.get_latency_samples();
            applyProofParam(inst, msg.target.parameterId, msg.value, 'live');
            const newLatency = inst.get_latency_samples();
            if (newLatency !== oldLatency) {
                this.port.postMessage({ type: LATENCY_CHANGED_MESSAGE_TYPE, latency: newLatency });
            }
            return;
        }

        const oldLatency = inst.get_latency_samples();

        switch ((msg as ProofMsg).type) {
            case INIT_SAB_MESSAGE_TYPE:
            case 'init':
                break;
            case 'param': {
                if (boundedId(msg.name)) {
                    applyProofParam(inst, msg.name, msg.value);
                }
                break;
            }
            case 'paramAutomation': {
                const paramId = msg.paramId;
                const segments = msg.segments;
                if (isProofAutomationParamId(paramId) && isProofAutomationSegments(segments)) {
                    this._setParamAutomation(paramId, segments);
                }
                break;
            }
            case 'reorder': {
                // Same shape check the live namespace applies. Indexing an
                // `order` that is missing, null or not an array threw a
                // TypeError into the onmessage catch and faulted the device
                // permanently.
                const order = msg.order;
                if (isModuleOrder(order)) {
                    inst.reorder(order[0], order[1], order[2], order[3], order[4]);
                }
                break;
            }
            case 'reset_integrated':
                inst.reset_integrated();
                break;
        }

        const newLatency = inst.get_latency_samples();
        if (newLatency !== oldLatency) {
            this.port.postMessage({ type: LATENCY_CHANGED_MESSAGE_TYPE, latency: newLatency });
        }
    }

    _setParamAutomation(paramId: number, segments: ProofAutomationSegment[]): void {
        const schedule: ProofParamAutomationSchedule = {
            paramId,
            segments,
            segmentIndex: 0,
            lastValue: undefined,
        };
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
            const schedule = this._paramAutomation[scheduleIndex];
            if (!schedule) {
                continue;
            }
            let segment = schedule.segments[schedule.segmentIndex];
            while (segment && schedule.segmentIndex < schedule.segments.length - 1 && frame >= segment.endFrame) {
                schedule.segmentIndex += 1;
                segment = schedule.segments[schedule.segmentIndex];
            }
            if (!segment || frame < segment.startFrame) {
                continue;
            }
            const value = proofAutomationValueAtFrame(segment, frame);
            if (value !== schedule.lastValue) {
                inst.set_param_by_id(schedule.paramId, value);
                schedule.lastValue = value;
            }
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
        if (!in0 || !out0) {
            return true;
        }
        if (this._faulted) {
            this._passthrough(input, output);
            return true;
        }
        const frames = out0.length;

        try {
            const inst = this._instance;
            const mem = this._memory?.buffer;
            if (!inst || !mem) {
                return true;
            }

            this._applyParamAutomation(this._clock.frame);

            const inLeftPtr = inst.get_input_left_ptr();
            const inRightPtr = inst.get_input_right_ptr();
            this._inLeftView.get(mem, inLeftPtr, frames).set(in0);
            this._inRightView.get(mem, inRightPtr, frames).set(input[1] ?? in0);

            const outLeftPtr = inst.process(frames);
            const outRightPtr = inst.get_right_ptr();

            // Re-read the live buffer AFTER process(): a Rust-side allocation can
            // grow the linear memory mid-call and detach the buffer the inputs were
            // written into, so output views must map the post-grow buffer (audit
            // RT-7). Reusing the pre-call `mem` here would let the cache hand back a
            // view over a detached (zero-length) buffer and silently emit stale
            // samples. Steady state (no grow) leaves the identity unchanged and
            // reuses the cached view with no allocation.
            const outMem = this._memory?.buffer ?? mem;

            out0.set(this._outLeftView.get(outMem, outLeftPtr, frames));
            const out1 = output[1];
            if (out1) {
                out1.set(this._outRightView.get(outMem, outRightPtr, frames));
            }

            this._meterCounter++;
            if (this._meterCounter >= 8) {
                this._meterCounter = 0;
                if (this._sabView) {
                    // Seqlock publish (audit RT-2): bump the counter odd (write in
                    // progress), write the 25 fields, then bump it even (write
                    // complete). A reader that samples an odd or changed counter
                    // around its read retries, so it never consumes a snapshot torn
                    // across these non-atomic float writes.
                    beginTelemetryPublish(this._sabSeqView);
                    this._sabView[0] = inst.get_input_lufs();
                    this._sabView[1] = inst.get_output_lufs();
                    this._sabView[2] = inst.get_output_st_lufs();
                    this._sabView[3] = inst.get_integrated_lufs();
                    this._sabView[4] = inst.get_true_peak_db();
                    this._sabView[5] = inst.get_lra();
                    this._sabView[6] = inst.get_correlation();
                    this._sabView[7] = inst.get_limiter_gr_db();
                    this._sabView[8] = inst.get_dynamics_gr(0);
                    this._sabView[9] = inst.get_dynamics_gr(1);
                    this._sabView[10] = inst.get_dynamics_gr(2);
                    this._sabView[11] = inst.get_dynamics_gr(3);
                    this._sabView[12] = inst.get_tap_peak_l(0);
                    this._sabView[13] = inst.get_tap_peak_r(0);
                    this._sabView[14] = inst.get_tap_peak_l(1);
                    this._sabView[15] = inst.get_tap_peak_r(1);
                    this._sabView[16] = inst.get_tap_peak_l(2);
                    this._sabView[17] = inst.get_tap_peak_r(2);
                    this._sabView[18] = inst.get_tap_peak_l(3);
                    this._sabView[19] = inst.get_tap_peak_r(3);
                    this._sabView[20] = inst.get_tap_peak_l(4);
                    this._sabView[21] = inst.get_tap_peak_r(4);
                    this._sabView[22] = inst.get_tap_peak_l(5);
                    this._sabView[23] = inst.get_tap_peak_r(5);
                    this._sabView[24] = inst.get_latency_samples();
                    // Close the seqlock: counter back to even (write complete).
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

registerProcessor('proof-processor', ProofProcessor);
