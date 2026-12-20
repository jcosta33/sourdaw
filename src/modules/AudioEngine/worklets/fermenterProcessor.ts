/**
 * AudioWorkletProcessor for the Fermenter synthesizer.
 *
 * Uses the generated wasm-bindgen JS bindings (daw_dsp.js) via initSync so all
 * WASM memory management is handled by the generated glue — no manual malloc/free.
 *
 * Messages from main thread:
 *   { type: 'init' }
 *   { type: 'init-sab', sab: SharedArrayBuffer, byteOffset: number }
 *   { type: 'dispose' }
 *   { type: 'noteOn', note, velocity, sampleFrame? }
 *   { type: 'noteOff', note, sampleFrame? }
 *   { type: 'param', name, value }
 *
 * Telemetry (peaks + oscilloscope waveform) is published into the SAB slot under
 * the shared seqlock (audit RT-3). It used to be a `postMessage` carrying a
 * freshly-allocated `Float32Array(128)` with a transfer list, issued from inside
 * `process()` — an allocation *and* a MessagePort send on the render thread.
 * Neither remains: steady-state `process()` now performs plain stores into an
 * already-mapped view between two `Atomics` counter bumps.
 */

import {
    advanceWorkletFrameClock,
    createWorkletFrameClock,
    nextWorkletFrame,
    WORKLET_RENDER_QUANTUM_FRAMES,
} from '#/infra/audioWorklet/workletFrameClock';

import { FERMENTER_AUTOMATION_PARAM_IDS } from '../models/FermenterAutomationParams';
import {
    FERMENTER_OFFLINE_NOTES_ADMITTED,
    type AdmitFermenterOfflineNotes,
    type FermenterOfflineNote,
    type FermenterNoteMessage,
} from '../models/FermenterOfflineNotes';
import { resolveProcessorWasmModule } from '../transformers/resolveProcessorWasmModule';
import { initSync, FermenterInstance } from '../wasm/daw_dsp.js';

import { assertFermenterOfflineNoteOrder } from './assertFermenterOfflineNoteOrder';
import { beginTelemetryPublish, endTelemetryPublish } from './telemetrySeqlock';
import { WasmView } from './wasmView';

/**
 * Port message discriminant, restated from the app-side owner
 * `src/infra/audioWorklet/workletPortMessages.ts` because this processor runs
 * in the isolated worklet realm and must not import app-side code; pinned
 * equal by `__tests__/workletPortMessageParity.spec.ts`.
 */
export const INIT_SAB_MESSAGE_TYPE = 'init-sab';

// Exclusive upper bound of the offline automation ordinal space. **Derived, not
// restated**: the ordinal table is dense 0..n-1 (pinned by
// `wasm/__tests__/dawDspFermenterAutomationOrdinals.spec.ts`), so its key count
// is exactly one past the highest ordinal Rust's `AUTOMATION_PARAM_NAMES` can
// index. This used to be a literal `15`, a fourth unpinned expression of a count
// three other places already carried; adding `oscWaveform` at ordinal 15 left it
// one short and the guard below silently dropped every offline waveform
// automation message. Reading the table means the next ordinal cannot repeat it.
//
// `models/` is the one layer both this worklet and `engine/FermenterNode` may
// import — `services-must-stay-pure` forbids the reverse direction — and the
// table is inert data, so nothing app-side follows it into the worklet bundle.
const AUTOMATION_PARAM_COUNT = Object.keys(FERMENTER_AUTOMATION_PARAM_IDS).length;

// The live transport schedules 100 ms ahead. At Web Audio's maximum valid
// 96 kHz context rate that spans 75 128-frame quanta; Fermenter's Rust engine
// can accept 256 events per quantum. 32,768 therefore covers more than the
// maximum on-time event throughput of one complete live look-ahead window
// (19,200) without allowing a malformed or hostile producer to grow the
// AudioWorklet heap forever. Overflow is a runtime fault, never a silent drop.
const MAX_PENDING_SCHEDULED_EVENTS = 32_768;

// Fermenter telemetry SAB layout. Duplicated (not imported) from
// engine/telemetryAllocator.ts on purpose — worklet code stays isolated from app
// modules, so both sides pin the same literals and the processor specs assert
// against them. Must match FERMENTER_IDX / FERMENTER_SLOT_FLOATS there.
const TELEMETRY_SLOT_FLOATS = 160;
const TELEMETRY_PEAK_L_IDX = 0;
const TELEMETRY_PEAK_R_IDX = 1;
const TELEMETRY_LIFECYCLE_IDX = 2;
const TELEMETRY_ACTIVE_VOICES_IDX = 3;
const TELEMETRY_SCOPE_BASE = 32;
const TELEMETRY_SCOPE_SAMPLES = 128;
const PROCESS_LIFECYCLE_SLEEP = 3;

/** Publish cadence in frames (~46 ms at 44.1 kHz) — unchanged from the port era. */
const TELEMETRY_PERIOD_FRAMES = 2048;

function camelToSnake(str: string): string {
    const snake = str.replaceAll(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
    if (snake === 'filter_cutoff') {
        return 'cutoff';
    }
    if (snake === 'filter_resonance') {
        return 'resonance';
    }
    if (snake === 'filter_env_amount') {
        return 'mod_env_to_filter';
    }
    if (snake === 'lfo_pitch_amount') {
        return 'mod_lfo_to_pitch';
    }
    if (snake === 'osc_engine') {
        return 'engine';
    }
    if (snake === 'osc_drift') {
        return 'drift';
    }
    if (snake === 'portamento_time') {
        return 'portamento';
    }
    return snake;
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

type FermenterControlMsg =
    | FermenterNoteMessage
    | { type: 'allNotesOff' }
    | { type: 'param'; name: string; value: number }
    | { type: 'paramAutomation'; paramId: number; segments: ParamAutomationSegment[] }
    | { type: 'patch'; patch: Record<string, number | number[]> };

type FermenterMsg =
    | AdmitFermenterOfflineNotes
    | { type: 'init' }
    | { type: typeof INIT_SAB_MESSAGE_TYPE; sab: SharedArrayBuffer; byteOffset: number }
    | { type: 'dispose' }
    | FermenterControlMsg;

type FermenterQueued = FermenterOfflineNote & { queueSequence: number };
type FermenterSchedulingMode = 'live' | 'offline';

function resolveSchedulingMode(options: unknown): FermenterSchedulingMode {
    if (options && typeof options === 'object' && 'processorOptions' in options) {
        const processorOptions = options.processorOptions;
        if (processorOptions && typeof processorOptions === 'object' && 'schedulingMode' in processorOptions) {
            return processorOptions.schedulingMode === 'offline' ? 'offline' : 'live';
        }
    }
    return 'live';
}

function queuedEventComesBefore(left: FermenterQueued, right: FermenterQueued): boolean {
    if (left.sampleFrame !== right.sampleFrame) {
        return left.sampleFrame < right.sampleFrame;
    }
    return left.queueSequence < right.queueSequence;
}

function silenceOutput(outputs: Float32Array[][]): void {
    const output = outputs[0];
    if (!output) {
        return;
    }
    for (let channel = 0; channel < output.length; channel++) {
        output[channel]?.fill(0);
    }
}

function safeFreeInstance(instance: FermenterInstance | null): void {
    if (!instance) {
        return;
    }
    try {
        instance.free();
    } catch (error) {
        console.error('FermenterProcessor instance free failed:', error);
    }
}

class FermenterProcessor extends AudioWorkletProcessor {
    _instance: FermenterInstance | null = null;
    _memory: WebAssembly.Memory | null = null;
    _ready = false;
    _clock = createWorkletFrameClock();
    _faulted = false;
    _disposed = false;
    _schedulingMode: FermenterSchedulingMode;
    _queue: FermenterQueued[] = [];
    _nextQueueSequence = 0;
    _offlineNotesAdmitted = false;
    _paramAutomation: ParamAutomationSchedule[] = [];
    /** Telemetry slot floats (peaks + scope waveform); null until `init-sab`. */
    _telemetryView: Float32Array | null = null;
    /** Int32 view over the same slot bytes — carries the seqlock counter (RT-2/RT-3). */
    _telemetrySeqView: Int32Array | null = null;
    _lastPublishedLifecycleState: number | null = null;
    // Cached WASM linear-memory views — reused across render quanta so process()
    // performs no per-block Float32Array allocation (audit RT-1); each revalidates
    // on a memory.grow() buffer-identity change (audit RT-7). See wasmView.ts.
    _outLeftView = new WasmView();
    _outRightView = new WasmView();

    constructor(...args: unknown[]) {
        super();
        this._schedulingMode = resolveSchedulingMode(args[0]);
        let wasmModule = resolveProcessorWasmModule(args[0]);
        this.port.onmessage = (event: MessageEvent<FermenterMsg>) => {
            if (this._isTerminated()) {
                return;
            }
            const msg = event.data;
            try {
                if (msg.type === 'dispose') {
                    wasmModule = null;
                    this._dispose();
                    return;
                }
                if (msg.type === 'init') {
                    if (this._ready) {
                        return;
                    }
                    if (!wasmModule) {
                        throw new TypeError('FermenterProcessor requires a compiled WASM module');
                    }
                    const moduleToInit = wasmModule;
                    wasmModule = null;
                    this._initWasm(moduleToInit);
                } else if (msg.type === INIT_SAB_MESSAGE_TYPE) {
                    this._telemetryView = new Float32Array(msg.sab, msg.byteOffset, TELEMETRY_SLOT_FLOATS);
                    this._telemetrySeqView = new Int32Array(msg.sab, msg.byteOffset, TELEMETRY_SLOT_FLOATS);
                    this._lastPublishedLifecycleState = null;
                } else if (msg.type === 'admit-offline-fermenter-notes') {
                    this._admitOfflineNotes(msg.notes);
                } else if (this._ready) {
                    this._handleMessage(msg);
                }
            } catch (error) {
                // Same policy as the process() catch below. A throw at the wasm
                // boundary may leave the instance trapped, and a trap carries no
                // message, so it cannot be told apart from a recoverable error.
                // Terminate the 0-input processor cleanly so it stops rendering.
                wasmModule = null;
                this._fault(error);
            }
        };
    }

    _isTerminated(): boolean {
        return this._disposed || this._faulted;
    }

    _clearRuntimeState(): FermenterInstance | null {
        this._queue.length = 0;
        this._nextQueueSequence = 0;
        this._paramAutomation.length = 0;
        this._telemetryView = null;
        this._telemetrySeqView = null;
        this._lastPublishedLifecycleState = null;
        this._outLeftView = new WasmView();
        this._outRightView = new WasmView();
        const instance = this._instance;
        this._instance = null;
        this._memory = null;
        this.port.onmessage = null;
        return instance;
    }

    _dispose(): void {
        if (this._disposed) {
            return;
        }
        this._disposed = true;
        this._ready = false;
        const instance = this._clearRuntimeState();
        safeFreeInstance(instance);
        this.port.close();
    }

    _fault(error: unknown): void {
        if (this._isTerminated()) {
            return;
        }
        this._faulted = true;
        this._ready = false;
        const message = error instanceof Error ? error.message : String(error);
        console.error('FermenterProcessor error:', error);
        // ADR 0052: never call `free()` on an engine that may be trapped —
        // `daw-dsp` aborts on panic over one shared singleton allocator heap,
        // and freeing inside a faulting render quantum is not RT-safe.
        this._clearRuntimeState();
        this.port.postMessage({ type: 'error', message });
        this.port.close();
    }

    _initWasm(wasmModule: WebAssembly.Module): void {
        const wasmExports = initSync({ module: wasmModule });
        if (this._isTerminated()) {
            return;
        }
        this._memory = wasmExports.memory;
        this._instance = new FermenterInstance(sampleRate, 32);
        this._ready = true;
        this.port.postMessage({ type: 'ready' });
    }

    _admitOfflineNotes(notes: FermenterOfflineNote[]): void {
        if (this._schedulingMode !== 'offline' || this._isTerminated() || !this._ready) {
            throw new Error('Fermenter offline processor is unavailable');
        }
        if (this._clock.started || currentFrame !== 0) {
            throw new Error('Fermenter offline notes arrived after rendering started');
        }
        if (this._offlineNotesAdmitted || this._queue.length > 0) {
            throw new Error('Fermenter offline notes were already queued');
        }
        assertFermenterOfflineNoteOrder(notes);
        for (const note of notes) {
            this._enqueue(note);
        }
        this._offlineNotesAdmitted = true;
        this.port.postMessage({ type: FERMENTER_OFFLINE_NOTES_ADMITTED });
    }

    _enqueue(msg: FermenterOfflineNote): void {
        if (this._schedulingMode === 'live' && this._queue.length >= MAX_PENDING_SCHEDULED_EVENTS) {
            throw new RangeError(
                `Fermenter scheduled-event queue exceeded ${MAX_PENDING_SCHEDULED_EVENTS} pending events`
            );
        }
        const queued: FermenterQueued = { ...msg, queueSequence: this._nextQueueSequence++ };
        let index = this._queue.length;
        this._queue.push(queued);

        while (index > 0) {
            const parentIndex = (index - 1) >>> 1;
            const parent = this._queue[parentIndex];
            if (!parent || !queuedEventComesBefore(queued, parent)) {
                break;
            }
            this._queue[index] = parent;
            index = parentIndex;
        }
        this._queue[index] = queued;
    }

    _dequeue(): FermenterQueued | undefined {
        const first = this._queue[0];
        if (!first) {
            return undefined;
        }

        const tail = this._queue.pop();
        if (this._queue.length === 0) {
            this._nextQueueSequence = 0;
            return first;
        }
        if (!tail) {
            return first;
        }

        let index = 0;
        let leftIndex = index * 2 + 1;
        let left = this._queue[leftIndex];
        while (left) {
            const rightIndex = leftIndex + 1;
            const right = this._queue[rightIndex];
            const childIndex = right && queuedEventComesBefore(right, left) ? rightIndex : leftIndex;
            const child = this._queue[childIndex]!;
            if (!queuedEventComesBefore(child, tail)) {
                break;
            }
            this._queue[index] = child;
            index = childIndex;
            leftIndex = index * 2 + 1;
            left = this._queue[leftIndex];
        }
        this._queue[index] = tail;
        return first;
    }

    _handleMessage(msg: FermenterControlMsg): void {
        if (msg.type === 'paramAutomation') {
            if (
                !Number.isInteger(msg.paramId) ||
                msg.paramId < 0 ||
                msg.paramId >= AUTOMATION_PARAM_COUNT ||
                msg.segments.length === 0
            ) {
                return;
            }
            const schedule: ParamAutomationSchedule = {
                paramId: msg.paramId,
                segments: msg.segments,
                segmentIndex: 0,
                lastValue: undefined,
            };
            const existingIndex = this._paramAutomation.findIndex(
                (candidate) => candidate.paramId === schedule.paramId
            );
            if (existingIndex >= 0) {
                this._paramAutomation[existingIndex] = schedule;
            } else {
                this._paramAutomation.push(schedule);
            }
            return;
        }
        if (msg.type === 'noteOn' || msg.type === 'noteOff' || msg.type === 'noteExpression') {
            const frame = msg.sampleFrame;
            if (frame !== undefined) {
                if (!Number.isSafeInteger(frame) || frame < 0) {
                    return;
                }
                if (frame >= nextWorkletFrame(this._clock, currentFrame)) {
                    this._enqueue({ ...msg, sampleFrame: frame });
                    return;
                }
            }
        }
        this._dispatch(msg);
    }

    _dispatch(msg: FermenterControlMsg | FermenterQueued): void {
        const inst = this._instance;
        if (!inst) {
            return;
        }
        switch (msg.type) {
            case 'noteOn':
                inst.note_on_with_channel(msg.note, msg.velocity, msg.channel ?? 0);
                break;
            case 'noteOff':
                // Without a channel every voice at the pitch is released —
                // the historical behaviour channel-unaware callers rely on.
                if (msg.channel === undefined) {
                    inst.note_off(msg.note);
                } else {
                    inst.note_off_on_channel(msg.note, msg.channel);
                }
                break;
            case 'noteExpression':
                // MPE per-note expression (audit MD-2). Scheduled expression
                // carries the note's own start frame and is enqueued behind the
                // noteOn at that frame, so the voice exists before it is bent.
                inst.note_expression(msg.note, msg.channel, msg.bendSemitones, msg.pressure, msg.slide);
                break;
            case 'allNotesOff':
                // Release every held voice in one message instead of the main
                // thread fanning out 128 structured-clone note-off postMessages
                // per device on transport stop. Drop any not-yet-dispatched
                // scheduled notes first so a queued future noteOn cannot retrigger
                // after the release. The 0..127 release loop runs on the audio
                // thread but allocates nothing and is bounded.
                this._queue.length = 0;
                this._nextQueueSequence = 0;
                for (let note = 0; note < 128; note++) {
                    inst.note_off(note);
                }
                break;
            case 'param': {
                const rustName = camelToSnake(msg.name);
                inst.set_param(rustName, msg.value);
                break;
            }
            case 'paramAutomation':
                break;
            case 'patch': {
                for (const [key, value] of Object.entries(msg.patch)) {
                    if (typeof value === 'number') {
                        inst.set_param(camelToSnake(key), value);
                    } else if (key === 'macros' && Array.isArray(value)) {
                        for (let index = 0; index < value.length; index++) {
                            inst.set_param(`macro${index}`, value[index] ?? 0);
                        }
                    }
                }
                break;
            }
        }
    }

    /**
     * Hand one scheduled event to the engine's per-block event list at its
     * offset within the block. Returns false when the list is full — the
     * engine's own answer, so no capacity constant is mirrored here.
     */
    _pushEvent(queued: FermenterQueued, offset: number): boolean {
        const inst = this._instance;
        if (!inst) {
            return false;
        }
        if (queued.type === 'noteOn') {
            return inst.push_note_on(queued.note, queued.velocity, queued.channel ?? 0, offset);
        }
        if (queued.type === 'noteOff') {
            // Without a channel every voice at the pitch is released —
            // the historical behaviour channel-unaware callers rely on.
            if (queued.channel === undefined) {
                return inst.push_note_off(queued.note, offset);
            }
            return inst.push_note_off_on_channel(queued.note, queued.channel, offset);
        }
        return inst.push_note_expression(
            queued.note,
            queued.channel,
            queued.bendSemitones,
            queued.pressure,
            queued.slide,
            offset
        );
    }

    /**
     * Move every event belonging to this block onto the engine's event list,
     * each carrying its sample offset within the block.
     *
     * This used to fire the events through the immediate setters *before*
     * `process()`, which applied all of them at frame 0 — so a scheduled note
     * was pulled back to the block boundary, up to 127 frames (2.6 ms at
     * 48 kHz) early, by a sawtooth error that wrecks programmed groove and
     * silently discards any humanise edit finer than a block.
     */
    _drainQueue(blockStartFrame: number, blockEndFrame: number): void {
        while (this._queue.length > 0) {
            const queued = this._queue[0];
            if (!queued || queued.sampleFrame >= blockEndFrame) {
                break;
            }
            // An event delivered after its own frame passed is placed as early
            // as this block can place it rather than being pushed negative.
            const offset = Math.max(0, queued.sampleFrame - blockStartFrame);
            if (!this._pushEvent(queued, offset)) {
                // The engine's list is full. Leave the remainder queued — they
                // render at the start of a later block rather than being lost.
                break;
            }
            this._dequeue();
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
            }
        }
    }

    _publishTelemetry(
        inst: FermenterInstance,
        outL: Float32Array,
        outR: Float32Array | null,
        lifecycleState: number
    ): void {
        const frames = outL.length;
        const telemetryView = this._telemetryView;
        if (!telemetryView) {
            return;
        }
        const lifecycleChanged = lifecycleState !== this._lastPublishedLifecycleState;
        const periodicPublishDue = this._clock.frame % TELEMETRY_PERIOD_FRAMES < frames;
        if (!lifecycleChanged && !periodicPublishDue) {
            return;
        }
        // Zero means the slot has never been published; store the DSP count plus one.
        const activeVoices = inst.active_voices() + 1;
        if (
            !lifecycleChanged &&
            lifecycleState === PROCESS_LIFECYCLE_SLEEP &&
            telemetryView[TELEMETRY_ACTIVE_VOICES_IDX] === activeVoices
        ) {
            return;
        }
        let peakL = 0;
        let peakR = 0;
        for (let index = 0; index < frames; index++) {
            const absL = Math.abs(outL[index] ?? 0);
            if (absL > peakL) {
                peakL = absL;
            }
            if (outR) {
                const absR = Math.abs(outR[index] ?? 0);
                if (absR > peakR) {
                    peakR = absR;
                }
            }
        }
        const step = frames / TELEMETRY_SCOPE_SAMPLES;
        beginTelemetryPublish(this._telemetrySeqView);
        telemetryView[TELEMETRY_PEAK_L_IDX] = peakL;
        telemetryView[TELEMETRY_PEAK_R_IDX] = peakR;
        telemetryView[TELEMETRY_LIFECYCLE_IDX] = lifecycleState;
        telemetryView[TELEMETRY_ACTIVE_VOICES_IDX] = activeVoices;
        for (let index = 0; index < TELEMETRY_SCOPE_SAMPLES; index++) {
            telemetryView[TELEMETRY_SCOPE_BASE + index] = outL[Math.floor(index * step)] ?? 0;
        }
        endTelemetryPublish(this._telemetrySeqView);
        this._lastPublishedLifecycleState = lifecycleState;
    }

    process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
        const blockStart = advanceWorkletFrameClock(this._clock, currentFrame, WORKLET_RENDER_QUANTUM_FRAMES);
        if (this._isTerminated()) {
            silenceOutput(outputs);
            return false;
        }
        if (!this._ready) {
            return true;
        }

        const output = outputs[0];
        if (!output || output.length < 2) {
            return true;
        }

        const out0 = output[0];
        if (!out0) {
            return true;
        }
        const frames = out0.length;

        try {
            const inst = this._instance;
            const mem = this._memory?.buffer;
            if (!inst || !mem) {
                return true;
            }

            // Drained after every render guard and inside the WASM fault
            // boundary. A declined block leaves its events queued, while a trap
            // from an offset-carrying push faults and reports like process().
            this._drainQueue(blockStart, blockStart + frames);
            this._applyParamAutomation(blockStart);
            const lifecycleState = inst.lifecycle_state();
            const out1 = output[1] ?? null;
            if (lifecycleState === PROCESS_LIFECYCLE_SLEEP) {
                inst.advance_silence();
                out0.fill(0);
                out1?.fill(0);
                this._publishTelemetry(inst, out0, out1, lifecycleState);
                return true;
            }
            const leftPtr = inst.process(frames);
            const rightPtr = inst.get_right_ptr();

            // Re-read the live buffer AFTER process(): a Rust-side allocation can
            // grow the linear memory mid-call and detach the previous buffer, so the
            // output views (also read below for peak/scope telemetry) must map the
            // post-grow buffer (audit RT-7). Steady state reuses the cached view.
            const outMem = this._memory?.buffer ?? mem;

            const outL = this._outLeftView.get(outMem, leftPtr, frames);
            out0.set(outL);

            let outR: Float32Array | null = null;
            if (out1) {
                outR = this._outRightView.get(outMem, rightPtr, frames);
                out1.set(outR);
            }

            // Publish telemetry (peaks + scope waveform) every 2048 frames
            // (~46 ms at 44.1 kHz) into the SAB slot (audit RT-3). Every store
            // below targets the already-mapped `telemetryView`, so this branch
            // allocates nothing and sends no port message; the two Atomics bumps
            // bracketing it are the shared seqlock, so a main-thread poll landing
            // mid-publish retries instead of pairing a new peak with a half-written
            // waveform. Skipped entirely when no slot was supplied.
            this._publishTelemetry(inst, outL, outR, lifecycleState);
        } catch (error) {
            silenceOutput(outputs);
            this._fault(error);
            return false;
        }

        return true;
    }
}

registerProcessor('fermenter-processor', FermenterProcessor);
