/**
 * AudioWorkletProcessor for the Grinder amp simulator.
 *
 * Uses the generated wasm-bindgen JS bindings via initSync so all WASM memory
 * management is handled by the generated glue — no manual malloc/free.
 *
 * Effect processor: reads from inputs[0], writes to outputs[0].
 */

import {
    advanceWorkletFrameClock,
    createWorkletFrameClock,
    WORKLET_RENDER_QUANTUM_FRAMES,
} from '#/infra/audioWorklet/workletFrameClock';

import { GrinderTimedParameterControl } from '../models/GrinderTimedParameterControl';
import { isLatencyReportRequest } from '../models/OfflineLatencyReport';
import { resolveProcessorWasmModule } from '../transformers/resolveProcessorWasmModule';
import { initSync, GrinderInstance } from '../wasm/daw_dsp.js';

import { EffectRestGate, GrinderRestTracker, isBlockSilent, isOutputQuiet } from './effectRestGate';
import {
    GRINDER_AUDIO_PARAM_DESCRIPTORS,
    GRINDER_AUTOMATABLE_PARAM_COUNT,
    GRINDER_AUTOMATION_BUFFER_SIZE,
    GRINDER_PARAM_DESCRIPTORS,
    GRINDER_TIMED_PARAM_DESCRIPTORS,
    MAX_GRINDER_BLOCK_SIZE,
} from './grinderAudioParamDescriptors';
import {
    MAX_PENDING_FALLBACK_CONTROLS,
    isNonNegativeSafeInteger,
    isRecord,
    type FallbackControlTarget,
    type ScheduledFallbackControl,
    type UnknownRecord,
} from './grinderControlMessages';
import { GrinderPresetAutomation } from './grinderPresetAutomation';
import { type LoadedNeuralModelDigest } from './grinderPresetControl';
import {
    applyDueFallbackControls,
    applyFallbackControl,
    completeOfflineGrinderSetup,
    handleFallbackControl,
    handleNeuralPatch,
    handlePreset,
    initializeFallbackControl,
    reportLatency,
} from './grinderRuntimeControl';
import { beginTelemetryPublish, endTelemetryPublish } from './telemetrySeqlock';
import { createProcessFault, reportProcessFault } from './workletProcessFault';

/**
 * Port message discriminants restated for the isolated worklet realm: the
 * worklet cannot import app-side code, so the main-thread values are mirrored
 * here.
 */
export const INIT_SAB_MESSAGE_TYPE = 'init-sab';
export const LATENCY_CHANGED_MESSAGE_TYPE = 'latency-changed';

const SILENCE_DB = -100;

class GrinderProcessor extends AudioWorkletProcessor {
    static get parameterDescriptors() {
        return GRINDER_PARAM_DESCRIPTORS;
    }

    _instance: GrinderInstance | null = null;
    _wasmInputLeft: Float32Array | null = null;
    _wasmInputRight: Float32Array | null = null;
    _wasmOutputLeft: Float32Array | null = null;
    _wasmOutputRight: Float32Array | null = null;
    _wasmAutomationValues: Float32Array | null = null;
    _wasmMemory: WebAssembly.Memory | null = null;
    _wasmMemoryBuffer: ArrayBuffer | null = null;
    _ready = false;
    _faulted = false;
    _processFault = createProcessFault();
    _meterCounter = 0;
    _sabView: Float32Array | null = null;
    /** Int32 view over the same slot bytes — carries the seqlock counter. */
    _sabSeqView: Int32Array | null = null;
    _fallbackControlGeneration: number | null = null;
    _fallbackControlTarget: FallbackControlTarget | null = null;
    _lastFallbackControlSequence = 0;
    _hasFallbackControlSequenceGap = false;
    readonly presetAutomation: GrinderPresetAutomation;
    _clock = createWorkletFrameClock();
    /** Digest of the model already parsed into the instance — the re-load gate's state. */
    _loadedNeuralModelDigest: LoadedNeuralModelDigest = { current: null };
    _pendingFallbackControls: Array<ScheduledFallbackControl | null> = Array.from(
        { length: MAX_PENDING_FALLBACK_CONTROLS },
        () => null
    );
    private _wasmModule: WebAssembly.Module | null = null;
    readonly _restGate = new EffectRestGate();
    readonly _restTracker = new GrinderRestTracker();
    private readonly _lastParamValues = new Float32Array(GRINDER_AUTOMATABLE_PARAM_COUNT).fill(Number.NaN);

    get isResting(): boolean {
        return this._restGate.isResting;
    }

    get restedBlocks(): number {
        return this._restGate.restedBlocks;
    }

    constructor(...args: unknown[]) {
        super();
        this._wasmModule = resolveProcessorWasmModule(args[0]);
        const timedParameters = GrinderTimedParameterControl.fromProcessorOptions(args[0]);
        this.presetAutomation = new GrinderPresetAutomation(timedParameters, MAX_GRINDER_BLOCK_SIZE, this._clock);
        this.port.onmessage = (event: MessageEvent<unknown>) => {
            this._handlePortMessage(event.data);
        };
    }

    private _handlePortMessage(message: unknown): void {
        try {
            this._routePortMessage(message);
        } catch (error) {
            // Same policy as the process() catch below. A throw at the wasm
            // boundary may leave the instance trapped, and a trap carries no
            // message, so it cannot be told apart from a recoverable error.
            // Report it and stop taking work; a worklet console reaches nobody.
            console.error('GrinderProcessor error:', error);
            this._faulted = true;
            this.port.postMessage({
                type: 'error',
                message: error instanceof Error ? error.message : String(error),
            });
        }
    }

    private _routePortMessage(message: unknown): void {
        if (!isRecord(message)) {
            return;
        }
        if (this._handleLifecycleMessage(message)) {
            return;
        }
        if (this._handleSabMessage(message)) {
            return;
        }
        if (isLatencyReportRequest(message)) {
            this._reportLatency();
            return;
        }
        if (initializeFallbackControl(this, message)) {
            return;
        }
        if (completeOfflineGrinderSetup(this, message)) {
            return;
        }
        if (handleFallbackControl(this, message)) {
            return;
        }
        if (handleNeuralPatch(this, message)) {
            return;
        }
        handlePreset(this, message);
    }

    private _handleLifecycleMessage(message: UnknownRecord): boolean {
        if (message.type === 'init') {
            this._handleInitMessage();
            return true;
        }
        if (message.type === 'reset' && this._instance !== null && !this._faulted) {
            this._instance.reset();
            this._restGate.wake();
            return true;
        }
        return false;
    }

    private _handleInitMessage(): void {
        if (this._ready) {
            return;
        }
        if (!this._wasmModule) {
            throw new TypeError('GrinderProcessor requires a compiled WASM module');
        }
        this._initWasm(this._wasmModule);
        this._wasmModule = null;
    }

    private _handleSabMessage(message: UnknownRecord): boolean {
        if (message.type !== INIT_SAB_MESSAGE_TYPE) {
            return false;
        }
        const sab = message.sab;
        if (!(sab instanceof SharedArrayBuffer)) {
            return false;
        }
        const byteOffset = message.byteOffset;
        if (!isNonNegativeSafeInteger(byteOffset)) {
            return false;
        }
        this._sabView = new Float32Array(sab, byteOffset, 32);
        this._sabSeqView = new Int32Array(sab, byteOffset, 32);
        return true;
    }

    _reportLatency(): void {
        reportLatency(this);
    }

    _applyFallbackControl(parameterId: string, value: number, reportLatencyChange: boolean): void {
        applyFallbackControl(this, parameterId, value, reportLatencyChange);
    }

    _applyDueFallbackControls(): void {
        applyDueFallbackControls(this);
    }

    _postLatencyChanged(latency: number): void {
        this.port.postMessage({ type: LATENCY_CHANGED_MESSAGE_TYPE, latency });
    }

    _initWasm(wasmModule: WebAssembly.Module): void {
        const wasmExports = initSync({ module: wasmModule });
        this._instance = new GrinderInstance(sampleRate);
        this._wasmMemory = wasmExports.memory;
        this._cacheWasmViews();
        this._ready = true;
        this.port.postMessage({ type: 'ready', latency: this._instance.get_latency_samples() });
    }

    _cacheWasmViews(): void {
        const instance = this._instance;
        const memory = this._wasmMemory;
        if (!instance || !memory) {
            throw new Error('Grinder WASM instance is unavailable');
        }

        const inputLeftPtr = instance.get_input_left_ptr();
        const inputRightPtr = instance.get_input_right_ptr();
        const outputLeftPtr = instance.get_output_left_ptr();
        const outputRightPtr = instance.get_right_ptr();
        const automationValuesPtr = instance.get_automation_values_ptr();
        if (!inputLeftPtr || !inputRightPtr || !outputLeftPtr || !outputRightPtr || !automationValuesPtr) {
            throw new Error('Grinder WASM buffers are unavailable');
        }

        const memoryBuffer = memory.buffer;
        this._wasmInputLeft = new Float32Array(memoryBuffer, inputLeftPtr, MAX_GRINDER_BLOCK_SIZE);
        this._wasmInputRight = new Float32Array(memoryBuffer, inputRightPtr, MAX_GRINDER_BLOCK_SIZE);
        this._wasmOutputLeft = new Float32Array(memoryBuffer, outputLeftPtr, MAX_GRINDER_BLOCK_SIZE);
        this._wasmOutputRight = new Float32Array(memoryBuffer, outputRightPtr, MAX_GRINDER_BLOCK_SIZE);
        this._wasmAutomationValues = new Float32Array(
            memoryBuffer,
            automationValuesPtr,
            GRINDER_AUTOMATION_BUFFER_SIZE
        );
        this._wasmMemoryBuffer = memoryBuffer;
    }

    _refreshWasmViewsIfMemoryChanged(): void {
        if (this._wasmMemory?.buffer !== this._wasmMemoryBuffer) {
            this._cacheWasmViews();
        }
    }

    _passthrough(input: Float32Array[], output: Float32Array[]): void {
        const leftIn = input[0];
        const rightIn = input[1] ?? leftIn;
        if (output[0] && leftIn) {
            output[0].set(leftIn);
        }
        if (output[1] && rightIn) {
            output[1].set(rightIn);
        }
    }

    private _passthroughWhenPresent(input: Float32Array[] | undefined, output: Float32Array[] | undefined): void {
        if (input && output) {
            this._passthrough(input, output);
        }
    }

    private _writeAutomation(automation: Float32Array, parameters: Record<string, Float32Array>, frames: number): void {
        for (let index = 0; index < GRINDER_AUTOMATABLE_PARAM_COUNT; index++) {
            const timed = GRINDER_TIMED_PARAM_DESCRIPTORS[index];
            if (
                this.presetAutomation.writeOwned(index, timed ? parameters[timed.name] : undefined, automation, frames)
            ) {
                continue;
            }
            const descriptor = GRINDER_AUDIO_PARAM_DESCRIPTORS[index];
            this._writeNativeAutomation(
                index,
                descriptor ? parameters[descriptor.name] : undefined,
                automation,
                frames
            );
        }
    }

    private _writeNativeAutomation(
        index: number,
        values: Float32Array | undefined,
        automation: Float32Array,
        frames: number
    ): void {
        if (!values || values.length === 0) {
            automation[index] = 0;
            return;
        }
        const valueCount = values.length === 1 ? 1 : Math.min(values.length, frames);
        this.presetAutomation.observeNative(index, values[valueCount - 1] ?? 0);
        automation[index] = valueCount;
        const offset = GRINDER_AUTOMATABLE_PARAM_COUNT + index * MAX_GRINDER_BLOCK_SIZE;
        for (let frame = 0; frame < valueCount; frame++) {
            automation[offset + frame] = values[frame] ?? 0;
        }
    }

    process(inputs: Float32Array[][], outputs: Float32Array[][], parameters: Record<string, Float32Array>): boolean {
        advanceWorkletFrameClock(this._clock, currentFrame, WORKLET_RENDER_QUANTUM_FRAMES);
        const input = inputs[0];
        const output = outputs[0];

        if (!this._ready || this._faulted) {
            this._passthroughWhenPresent(input, output);
            return true;
        }
        if (!input || input.length === 0 || !output || output.length === 0) {
            return true;
        }

        const out0 = output[0];
        if (!out0) {
            return true;
        }
        const frames = out0.length;
        if (frames > MAX_GRINDER_BLOCK_SIZE) {
            this._passthrough(input, output);
            return true;
        }

        try {
            this._renderBlock(input, output, parameters, out0);
        } catch {
            this._faulted = true;
            reportProcessFault(this.port, this._processFault, this._clock.frame, 'process-failed');
            this._passthrough(input, output);
        }

        return true;
    }

    private _hasOutputViews(): boolean {
        return this._wasmOutputLeft !== null && this._wasmOutputRight !== null;
    }

    private _renderBlock(
        input: Float32Array[],
        output: Float32Array[],
        parameters: Record<string, Float32Array>,
        out0: Float32Array
    ): void {
        const frames = out0.length;
        this._applyDueFallbackControls();
        // Revalidate cached WASM-memory views each quantum: a Rust-side
        // allocation can grow the linear memory and detach the old buffer,
        // leaving the init-time views zero-length. This is a buffer-identity
        // compare in steady state — no allocation — and only rebuilds on an
        // actual growth event. The message-path refresh above does not cover
        // growth that happens purely from process() DSP.
        this._refreshWasmViewsIfMemoryChanged();
        const wasmAutomationValues = this._wasmAutomationValues;
        const in0 = input[0];
        if (!wasmAutomationValues || !in0) {
            if (!in0) {
                this._passthrough(input, output);
            }
            return;
        }

        this._writeAutomation(wasmAutomationValues, parameters, frames);
        this._observeAutomationWake(wasmAutomationValues);

        const in1 = input[1] ?? in0;
        const inputSilent = isBlockSilent(in0, in1, frames);
        const holdover = this._restTracker.holdoverFrames(sampleRate);
        if (this._restGate.skipIfSilent(holdover, inputSilent, output)) {
            return;
        }

        this._executeWasmBlock(input, output, out0, holdover);
    }

    private _executeWasmBlock(
        input: Float32Array[],
        output: Float32Array[],
        out0: Float32Array,
        holdover: number
    ): void {
        const frames = out0.length;
        const inst = this._instance;
        const wasmInputLeft = this._wasmInputLeft;
        const wasmInputRight = this._wasmInputRight;
        const in0 = input[0];
        if (!inst || !wasmInputLeft || !wasmInputRight || !this._hasOutputViews() || !in0) {
            return;
        }

        const in1 = input[1] ?? in0;
        wasmInputLeft.set(in0);
        wasmInputRight.set(in1);

        if (!inst.process_automated(frames)) {
            this._passthrough(input, output);
            return;
        }

        // process_automated() may have grown WASM memory and detached the
        // buffer the cached output views map: the pre-call refresh above
        // cannot see growth that happens inside the DSP call itself.
        // Revalidate and re-read the output views before copying out, or we
        // would read from a detached, zero-length view and emit silence.
        this._refreshWasmViewsIfMemoryChanged();
        if (this._copyProcessedOutput(input, output, out0, frames)) {
            const inputSilent = isBlockSilent(in0, in1, frames);
            const outputQuiet = isOutputQuiet(out0, output[1] ?? out0, frames);
            const enteredRest = this._restGate.recordProcessed(holdover, inputSilent && outputQuiet, frames);
            this._publishMeters(inst, enteredRest);
        }
    }

    private _observeAutomationWake(automation: Float32Array): void {
        for (let index = 0; index < GRINDER_AUTOMATABLE_PARAM_COUNT; index++) {
            const count = automation[index] ?? 0;
            if (count === 0) {
                continue;
            }
            if (count > 1) {
                this._restGate.wake();
                continue;
            }
            const offset = GRINDER_AUTOMATABLE_PARAM_COUNT + index * MAX_GRINDER_BLOCK_SIZE;
            const value = automation[offset] ?? 0;
            if (value !== this._lastParamValues[index]) {
                this._lastParamValues[index] = value;
                this._restGate.wake();
            }
        }
    }

    private _copyProcessedOutput(
        input: Float32Array[],
        output: Float32Array[],
        out0: Float32Array,
        frames: number
    ): boolean {
        const outLeft = this._wasmOutputLeft;
        const outRight = this._wasmOutputRight;
        if (!outLeft || !outRight) {
            this._passthrough(input, output);
            return false;
        }
        const out1 = output[1];
        for (let frame = 0; frame < frames; frame++) {
            out0[frame] = outLeft[frame] ?? 0;
            if (out1) {
                out1[frame] = outRight[frame] ?? 0;
            }
        }
        return true;
    }

    private _publishMeters(inst: GrinderInstance, enteredRest: boolean): void {
        this._meterCounter++;
        if (!enteredRest && this._meterCounter < 8) {
            return;
        }
        this._meterCounter = 0;
        const sabView = this._sabView;
        if (!sabView) {
            return;
        }
        // Seqlock publish: counter odd, ten non-atomic float stores,
        // counter even. Prevents a poll from pairing a gate state with
        // a latency from a different quantum.
        beginTelemetryPublish(this._sabSeqView);
        if (enteredRest) {
            sabView[0] = SILENCE_DB;
            sabView[1] = SILENCE_DB;
            sabView[2] = SILENCE_DB;
            sabView[3] = SILENCE_DB;
            sabView[4] = 0;
            sabView[5] = SILENCE_DB;
        } else {
            sabView[0] = inst.get_input_db();
            sabView[1] = inst.get_preamp_db();
            sabView[2] = inst.get_power_amp_db();
            sabView[3] = inst.get_output_db();
            sabView[4] = inst.get_gate_open();
            sabView[5] = inst.get_gate_envelope_db();
        }
        sabView[6] = inst.get_sag_voltage();
        sabView[7] = inst.get_latency_samples();
        sabView[8] = inst.get_neural_cpu_percent();
        sabView[9] = inst.get_neural_warmup_progress();
        endTelemetryPublish(this._sabSeqView);
    }
}

registerProcessor('grinder-processor', GrinderProcessor);
