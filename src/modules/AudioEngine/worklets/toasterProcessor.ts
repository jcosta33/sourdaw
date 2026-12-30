/**
 * AudioWorkletProcessor for the Toaster drum machine.
 *
 * Uses the generated wasm-bindgen JS bindings (daw_dsp.js) via initSync so all
 * WASM memory management is handled by the generated glue — no manual malloc/free.
 *
 * Messages from main thread:
 *   { type: 'init' }
 *   { type: 'noteOn', pad, velocity, note, sampleFrame? }
 *   { type: 'noteOff', pad, sampleFrame? }
 *   { type: 'admit-offline-toaster-notes', notes }
 *   { type: 'scheduledHit', pad, velocity, note, sampleFrame, padParams: [{ id, value }] }
 *   { type: 'cancelScheduled' }
 *   { type: 'fillState', active }
 *   { type: 'param', name, value }
 *   { type: 'padParam', pad, name, value }
 *   { type: 'padDryRouted', pad, routed }
 *   { type: 'resetPadDryRouting' }
 */

import {
    advanceWorkletFrameClock,
    createWorkletFrameClock,
    nextWorkletFrame,
    WORKLET_RENDER_QUANTUM_FRAMES,
} from '#/infra/audioWorklet/workletFrameClock';

import { TOASTER_AUTOMATION_PARAM_IDS } from '../models/ToasterAutomationParams';
import { mapToasterKitParamToDspParam } from '../models/ToasterKitParamNames';
import {
    TOASTER_OFFLINE_NOTES_ADMITTED,
    type AdmitToasterOfflineNotes,
    type ToasterNoteMessage,
    type ToasterOfflineNote,
} from '../models/ToasterOfflineNotes';
import { PAD_PARAM_MAP } from '../models/ToasterPadParamNames';
import { resolveProcessorWasmModule } from '../transformers/resolveProcessorWasmModule';
import { initSync, ToasterInstance } from '../wasm/daw_dsp.js';

import { assertToasterOfflineNoteOrder } from './assertToasterOfflineNoteOrder';
import { beginTelemetryPublish, endTelemetryPublish } from './telemetrySeqlock';
import { createProcessFault, reportProcessFault } from './workletProcessFault';

/**
 * Port message discriminant restated for the isolated worklet realm: the
 * worklet cannot import app-side code, and parity tests pin it equal to the
 * main-thread value.
 */
export const INIT_SAB_MESSAGE_TYPE = 'init-sab';

/** Pad count the ToasterInstance is created with; the allNotesOff release loop spans 0..PAD_COUNT-1. */
const TOASTER_PAD_COUNT = 16;
const TOASTER_MAX_BLOCK_SIZE = 4096;
const TOASTER_OUTPUT_COUNT = 1 + TOASTER_PAD_COUNT;

/**
 * The offline automation ordinals this worklet will forward to
 * `set_param_by_id`, **derived** from the shared table rather than restated.
 *
 * This used to be `TOASTER_AUTOMATION_PARAM_COUNT = 3`, a second expression of
 * `Object.keys(TOASTER_AUTOMATION_PARAM_IDS).length` living in a file that could
 * not see the table at all. A fourth parameter added to the table would have
 * been silently dropped here — the same shape as the Fermenter `oscWaveform`
 * bug, where a pinned count left the guard one ordinal short and every offline
 * waveform automation message died before reaching the engine.
 *
 * A **set**, not a count: `TOASTER_AUTOMATION_PARAM_IDS` is a `Record`, so
 * nothing forces its ordinals to stay dense `0..n-1`, and a key count is only a
 * valid bound while they are. Membership is the guard the contract actually
 * wants — admit exactly the ordinals Rust can dispatch — and it stays correct
 * if a hole is ever introduced. Built once at module scope; `Set.has` on the
 * message path allocates nothing.
 */
const TOASTER_AUTOMATION_ORDINALS: ReadonlySet<number> = new Set(Object.values(TOASTER_AUTOMATION_PARAM_IDS));
const PROCESS_LIFECYCLE_SLEEP = 3;
const TELEMETRY_LIFECYCLE_IDX = 0;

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
function isParamAutomationSegment(value: unknown): value is ParamAutomationSegment {
    return (
        typeof value === 'object' &&
        value !== null &&
        'startFrame' in value &&
        'endFrame' in value &&
        'startValue' in value &&
        'endValue' in value &&
        typeof value.startFrame === 'number' &&
        typeof value.endFrame === 'number' &&
        typeof value.startValue === 'number' &&
        typeof value.endValue === 'number' &&
        Number.isInteger(value.startFrame) &&
        Number.isInteger(value.endFrame) &&
        value.startFrame >= 0 &&
        value.endFrame >= value.startFrame &&
        Number.isFinite(value.startValue) &&
        Number.isFinite(value.endValue)
    );
}

/**
 * The schedule law shared with the main-thread node — the two must stay
 * identical. Segments chain from the first one, whose opening frame may sit
 * anywhere at or past 0: a clip-scoped lane on a clip that starts after
 * the region start compiles to a stream opening mid-render. Before that frame
 * the parameter holds its pre-stream value — `_applyParamAutomation` skips the
 * schedule until the opening frame arrives, which is what keeps the hold.
 */
function isContiguousAutomationSchedule(value: unknown): value is ParamAutomationSegment[] {
    if (!Array.isArray(value) || value.length === 0) {
        return false;
    }
    const candidates: unknown[] = value;
    let previousEndFrame: number | null = null;
    for (const candidate of candidates) {
        if (
            !isParamAutomationSegment(candidate) ||
            (previousEndFrame !== null && candidate.startFrame !== previousEndFrame)
        ) {
            return false;
        }
        previousEndFrame = candidate.endFrame;
    }
    return true;
}

function toEngineKitParamValue(name: string, value: number): number {
    // ToasterKit persists delayTime in milliseconds; StereoDelay::set_param
    // consumes seconds and multiplies by sample rate. Both the live camelCase
    // write and the hydrated/offline snake_case write converge here.
    if (name === 'delay_time') {
        return value / 1000;
    }
    return value;
}

type ToasterMsg =
    | { type: 'init' }
    | { type: typeof INIT_SAB_MESSAGE_TYPE; sab: SharedArrayBuffer; byteOffset: number }
    | { type: 'dispose' }
    | ToasterNoteMessage
    | {
          type: 'scheduledHit';
          pad: number;
          velocity: number;
          note?: number;
          sampleFrame: number;
          // Numeric TOASTER_PAD_PARAM_IDS entries, translated on the main
          // thread: applying a string-keyed lock here would heap-allocate in
          // the wasm glue inside process() (#4633). Each entry is staged as a
          // per-hit lock overlay — consumed by the note_on that follows and
          // cleared, never persisted to the pad (#4636).
          padParams: Array<{ id: number; value: number }>;
          fillCondition?: 'fill' | 'not-fill';
      }
    | { type: 'cancelScheduled' }
    | { type: 'fillState'; active: boolean }
    | { type: 'allNotesOff' }
    | { type: 'param'; name: string; value: number }
    | { type: 'paramAutomation'; paramId: number; segments: ParamAutomationSegment[] }
    | { type: 'padParam'; pad: number; name: string; value: number }
    | { type: 'padDryRouted'; pad: number; routed: boolean }
    | { type: 'resetPadDryRouting' };

type ToasterQueued =
    | ToasterOfflineNote
    | {
          type: 'scheduledHit';
          pad: number;
          velocity: number;
          note?: number;
          sampleFrame: number;
          padParams: Array<{ id: number; value: number }>;
          fillCondition?: 'fill' | 'not-fill';
      };

class ToasterProcessor extends AudioWorkletProcessor {
    _instance: ToasterInstance | null = null;
    _memory: WebAssembly.Memory | null = null;
    _ready = false;
    _clock = createWorkletFrameClock();
    _faulted = false;
    _processFault = createProcessFault();
    _queue: ToasterQueued[] = [];
    _queueHead = 0;
    _fillActive = false;
    _outputBasePtr = 0;
    _outputViews: Array<[Float32Array, Float32Array]> = [];
    _paramAutomation: ParamAutomationSchedule[] = [];
    _telemetryView: Float32Array | null = null;
    _telemetrySeqView: Int32Array | null = null;
    _lastLifecycleState = -1;
    _disposed = false;
    _offlineNotesAdmitted = false;

    constructor(...args: unknown[]) {
        super();
        let wasmModule = resolveProcessorWasmModule(args[0]);
        this.port.onmessage = (event: MessageEvent<ToasterMsg | AdmitToasterOfflineNotes>) => {
            const msg = event.data;
            try {
                if (msg.type === 'dispose') {
                    this._disposed = true;
                    this._telemetryView = null;
                    this._telemetrySeqView = null;
                    this.port.postMessage({ type: 'disposed' });
                } else if (msg.type === INIT_SAB_MESSAGE_TYPE) {
                    this._telemetryView = new Float32Array(msg.sab, msg.byteOffset);
                    this._telemetrySeqView = new Int32Array(msg.sab, msg.byteOffset);
                } else if (msg.type === 'init') {
                    if (this._ready) {
                        return;
                    }
                    if (!wasmModule) {
                        throw new TypeError('ToasterProcessor requires a compiled WASM module');
                    }
                    this._initWasm(wasmModule);
                    wasmModule = null;
                } else if (msg.type === 'admit-offline-toaster-notes') {
                    this._admitOfflineNotes(msg.notes);
                } else if (this._ready && !this._faulted) {
                    this._handleMessage(msg);
                }
            } catch (error) {
                // Same policy as the process() catch below. A throw at the wasm
                // boundary may leave the instance trapped, and a trap carries no
                // message, so it cannot be told apart from a recoverable error.
                // Reporting only while `!_ready` left a post-startup fault in a
                // worklet console, with the device still accepting work after.
                console.error('ToasterProcessor error:', error);
                this._faulted = true;
                this.port.postMessage({
                    type: 'error',
                    message: error instanceof Error ? error.message : String(error),
                });
            }
        };
    }

    _admitOfflineNotes(notes: ToasterOfflineNote[]): void {
        if (this._disposed || this._faulted || !this._ready) {
            throw new Error('Toaster offline processor is unavailable');
        }
        if (this._clock.started || currentFrame !== 0) {
            throw new Error('Toaster offline notes arrived after rendering started');
        }
        if (this._offlineNotesAdmitted || this._queue.length > 0) {
            throw new Error('Toaster offline notes were already queued');
        }
        assertToasterOfflineNoteOrder(notes);
        // The port owns this structured clone. Adopt its ordered queue before
        // acknowledging; processing retains the same render-quantum dispatch.
        this._queue = notes;
        this._offlineNotesAdmitted = true;
        this.port.postMessage({ type: TOASTER_OFFLINE_NOTES_ADMITTED });
    }

    _initWasm(wasmModule: WebAssembly.Module): void {
        const wasmExports = initSync({ module: wasmModule });
        this._memory = wasmExports.memory;
        this._instance = new ToasterInstance(sampleRate, TOASTER_PAD_COUNT);
        this._cacheOutputViews(this._instance.process(0), this._memory.buffer);
        this._ready = true;
        this._publishLifecycle(this._instance.lifecycle_state());
        this.port.postMessage({ type: 'ready' });
    }

    _cacheOutputViews(basePtr: number, memory: ArrayBuffer): void {
        this._outputBasePtr = basePtr;
        this._outputViews = Array.from({ length: TOASTER_OUTPUT_COUNT }, (_, outputIndex) => {
            const firstChannel = outputIndex === 0 ? 0 : 2 + (outputIndex - 1) * 2;
            const leftOffset = basePtr + firstChannel * TOASTER_MAX_BLOCK_SIZE * Float32Array.BYTES_PER_ELEMENT;
            const rightOffset = leftOffset + TOASTER_MAX_BLOCK_SIZE * Float32Array.BYTES_PER_ELEMENT;
            return [
                new Float32Array(memory, leftOffset, TOASTER_MAX_BLOCK_SIZE),
                new Float32Array(memory, rightOffset, TOASTER_MAX_BLOCK_SIZE),
            ];
        });
    }

    _enqueue(msg: ToasterQueued): void {
        let lo = this._queueHead;
        let hi = this._queue.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            const midMsg = this._queue[mid];
            if (midMsg && midMsg.sampleFrame <= msg.sampleFrame) {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        this._queue.splice(lo, 0, msg);
    }

    _handleMessage(msg: ToasterMsg): void {
        if (msg.type === 'paramAutomation') {
            if (
                !Number.isInteger(msg.paramId) ||
                !TOASTER_AUTOMATION_ORDINALS.has(msg.paramId) ||
                !isContiguousAutomationSchedule(msg.segments)
            ) {
                return;
            }
            const schedule = { paramId: msg.paramId, segments: msg.segments, segmentIndex: 0, lastValue: undefined };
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
        if (msg.type === 'noteOn' || msg.type === 'noteOff' || msg.type === 'scheduledHit') {
            if (msg.sampleFrame !== undefined && msg.sampleFrame > nextWorkletFrame(this._clock, currentFrame)) {
                this._enqueue({ ...msg, sampleFrame: msg.sampleFrame });
                return;
            }
        }
        this._dispatch(msg);
    }

    _dispatch(msg: ToasterMsg | ToasterQueued): void {
        const inst = this._instance;
        if (!inst) {
            return;
        }
        switch (msg.type) {
            case 'init':
            case INIT_SAB_MESSAGE_TYPE:
            case 'dispose':
                break;
            case 'noteOn':
                if (msg.voiceId !== undefined) {
                    inst.note_on_with_voice(
                        msg.pad,
                        msg.velocity,
                        msg.note ?? 60,
                        msg.channel ?? 0,
                        msg.voiceId
                    );
                } else if (msg.channel !== undefined) {
                    inst.note_on_with_channel(msg.pad, msg.velocity, msg.note ?? 60, msg.channel);
                } else {
                    inst.note_on(msg.pad, msg.velocity, msg.note ?? 60);
                }
                break;
            case 'noteOff':
                if (msg.voiceId !== undefined) {
                    inst.note_off_with_voice(msg.pad, msg.voiceId);
                } else if (msg.channel !== undefined) {
                    inst.note_off_with_channel(msg.pad, msg.channel);
                } else {
                    inst.note_off(msg.pad);
                }
                break;
            case 'scheduledHit':
                if (msg.fillCondition === 'fill' && !this._fillActive) {
                    break;
                }
                if (msg.fillCondition === 'not-fill' && this._fillActive) {
                    break;
                }
                // Locks stage into the engine's per-hit overlay: note_on
                // consumes and clears them, so a locked step never rewrites
                // the pad — and no parameter, engine type included, needs a
                // restore write afterwards (#4636).
                for (const param of msg.padParams) {
                    inst.set_pad_param_lock_by_id(msg.pad, param.id, param.value);
                }
                inst.note_on(msg.pad, msg.velocity, msg.note ?? 60);
                break;
            case 'cancelScheduled': {
                // Fill/tempo edits invalidate sequencer hits, but must not erase
                // timestamped MIDI note-on/off events sharing this instrument.
                let writeIndex = 0;
                for (let readIndex = this._queueHead; readIndex < this._queue.length; readIndex++) {
                    const queued = this._queue[readIndex];
                    if (queued && queued.type !== 'scheduledHit') {
                        this._queue[writeIndex] = queued;
                        writeIndex++;
                    }
                }
                this._queue.length = writeIndex;
                this._queueHead = 0;
                break;
            }
            case 'fillState':
                this._fillActive = msg.active;
                break;
            case 'allNotesOff':
                // Release every pad in one message instead of the main thread
                // fanning out 16 structured-clone note-off postMessages per device
                // on transport stop. Drop not-yet-dispatched scheduled hits first
                // so a queued future noteOn cannot retrigger after the release.
                this._queue.length = 0;
                this._queueHead = 0;
                for (let pad = 0; pad < TOASTER_PAD_COUNT; pad++) {
                    inst.note_off(pad);
                }
                break;
            case 'param':
                {
                    const name = mapToasterKitParamToDspParam({ paramId: msg.name }) ?? msg.name;
                    inst.set_param(name, toEngineKitParamValue(name, msg.value));
                }
                break;
            case 'paramAutomation':
                break;
            case 'padParam':
                inst.set_pad_param(msg.pad, PAD_PARAM_MAP[msg.name] ?? msg.name, msg.value);
                break;
            case 'padDryRouted':
                inst.set_pad_dry_routed(msg.pad, msg.routed);
                break;
            case 'resetPadDryRouting':
                inst.reset_pad_dry_routing();
                break;
        }
        this._publishLifecycle(inst.lifecycle_state());
    }

    _drainQueue(blockEndFrame: number): void {
        while (this._queueHead < this._queue.length) {
            const queued = this._queue[this._queueHead];
            if (!queued || queued.sampleFrame >= blockEndFrame) {
                break;
            }
            this._dispatch(queued);
            this._queueHead++;
        }
        if (this._queueHead >= this._queue.length) {
            this._queue.length = 0;
            this._queueHead = 0;
        }
    }

    _applyParamAutomation(frame: number): void {
        const inst = this._instance;
        if (!inst) {
            return;
        }
        for (let scheduleIndex = 0; scheduleIndex < this._paramAutomation.length; scheduleIndex++) {
            const schedule = this._paramAutomation[scheduleIndex]!;
            // A schedule that opens mid-render (#4744) holds the parameter's
            // pre-stream value until its first frame: nothing is written.
            if (frame < schedule.segments[0]!.startFrame) {
                continue;
            }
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

    _publishLifecycle(lifecycleState: number): void {
        const telemetryView = this._telemetryView;
        const telemetrySeqView = this._telemetrySeqView;
        if (!telemetryView || !telemetrySeqView || lifecycleState === this._lastLifecycleState) {
            return;
        }
        beginTelemetryPublish(telemetrySeqView);
        telemetryView[TELEMETRY_LIFECYCLE_IDX] = lifecycleState;
        endTelemetryPublish(telemetrySeqView);
        this._lastLifecycleState = lifecycleState;
    }

    process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
        const blockStart = advanceWorkletFrameClock(this._clock, currentFrame, WORKLET_RENDER_QUANTUM_FRAMES);
        if (this._disposed) {
            return false;
        }
        if (this._faulted) {
            return false;
        }
        if (!this._ready) {
            return true;
        }

        const parentOutput = outputs[0];
        if (!parentOutput || parentOutput.length < 2) {
            return true;
        }

        const out0 = parentOutput[0];
        if (!out0) {
            return true;
        }
        const frames = out0.length;
        if (frames > TOASTER_MAX_BLOCK_SIZE) {
            // The WASM instance has fixed RT buffers. An unexpected oversized
            // quantum is silenced without advancing DSP state or reading past them.
            for (const output of outputs) {
                for (const channel of output) {
                    channel.fill(0);
                }
            }
            return true;
        }

        try {
            const blockEndFrame = blockStart + frames;
            this._drainQueue(blockEndFrame);
            const inst = this._instance;
            const mem = this._memory?.buffer;
            if (!inst || !mem) {
                return true;
            }

            this._applyParamAutomation(blockStart);
            const lifecycleState = inst.lifecycle_state();
            if (lifecycleState === PROCESS_LIFECYCLE_SLEEP) {
                inst.advance_silence(frames);
                for (let outputIndex = 0; outputIndex < outputs.length; outputIndex++) {
                    const output = outputs[outputIndex];
                    if (!output) {
                        continue;
                    }
                    for (let channelIndex = 0; channelIndex < output.length; channelIndex++) {
                        output[channelIndex]?.fill(0);
                    }
                }
                this._publishLifecycle(lifecycleState);
                return true;
            }
            const leftPtr = inst.process(frames);
            // Re-read the live buffer AFTER process(): a Rust-side allocation can
            // grow the linear memory mid-call and detach the pre-call `mem`, so the
            // cache must revalidate against the CURRENT buffer (audit RT-7).
            // Comparing the stale cache against the equally-stale `mem` would match
            // after a mid-process grow and skip the rebuild, leaving the output
            // views mapping detached (NaN/zero) memory.
            const liveMem = this._memory?.buffer ?? mem;
            const cachedMemory = this._outputViews[0]?.[0].buffer;
            if (leftPtr !== this._outputBasePtr || cachedMemory !== liveMem) {
                this._cacheOutputViews(leftPtr, liveMem);
            }

            const outputCount = Math.min(outputs.length, this._outputViews.length);
            for (let outputIndex = 0; outputIndex < outputCount; outputIndex++) {
                const output = outputs[outputIndex];
                const views = this._outputViews[outputIndex];
                if (!output || !views) {
                    continue;
                }
                const outLeft = output[0];
                const outRight = output[1];
                for (let frame = 0; frame < frames; frame++) {
                    if (outLeft) {
                        outLeft[frame] = views[0][frame]!;
                    }
                    if (outRight) {
                        outRight[frame] = views[1][frame]!;
                    }
                }
            }
            this._publishLifecycle(inst.lifecycle_state());
        } catch {
            this._faulted = true;
            for (let outputIndex = 0; outputIndex < outputs.length; outputIndex++) {
                const output = outputs[outputIndex];
                if (!output) {
                    continue;
                }
                for (let channelIndex = 0; channelIndex < output.length; channelIndex++) {
                    output[channelIndex]?.fill(0);
                }
            }
            reportProcessFault(this.port, this._processFault, this._clock.frame, 'process-failed');
            return false;
        }

        return true;
    }
}

registerProcessor('toaster-processor', ToasterProcessor);
