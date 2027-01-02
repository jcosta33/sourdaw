/**
 * AudioWorkletProcessor for the Knead pitch editor.
 *
 * Manages the WASM KneadInstance and applies pitch shifts derived from
 * the current playback position and the active clip's NoteBlobs.
 */

import {
    advanceWorkletFrameClock,
    createWorkletFrameClock,
    WORKLET_RENDER_QUANTUM_FRAMES,
} from '#/infra/audioWorklet/workletFrameClock';

import { createLatencyReport, REPORT_LATENCY_MESSAGE_TYPE } from '../models/OfflineLatencyReport';
import { applyKneadParam } from '../models/OfflineParamReplay';
import { resolveProcessorWasmModule } from '../transformers/resolveProcessorWasmModule';
import { initSync, KneadInstance } from '../wasm/daw_dsp.js';

import {
    ALWAYS_ACTIVE_HOLDOVER,
    EffectRestGate,
    KneadGlideTracker,
    fillSilentChannels,
    isBlockSilent,
    isOutputQuiet,
} from './effectRestGate';
import { WasmView } from './wasmView';
import { createProcessFault, reportProcessFault } from './workletProcessFault';

/**
 * Runtime surface of the current daw-dsp crate's KneadInstance. An older WASM
 * binary may lack these exports, so the methods are optional here and the
 * processor feature-detects them: with an older binary the worklet keeps
 * processing (unshifted, right channel mirrored from left) instead of throwing
 * a TypeError and faulting into permanent passthrough.
 */
type KneadRuntimeInstance = KneadInstance & {
    set_shift_semitones?(semitones: number): void;
    set_retune_speed_ms?(ms: number): void;
    set_formant_preserve?(preserve: boolean): void;
    get_right_ptr?(): number;
};

type KneadClipBlob = {
    startTime: number;
    endTime: number;
    pitchCenterCents: number;
    originalPitchCenterCents: number;
};

type KneadClip = {
    startBeat: number;
    endBeat: number;
    /**
     * Song time, in seconds, at which this clip starts — integrated through the
     * tempo map by the publisher, because the map lives on the main thread and
     * only a beat is meaningful without it.
     */
    startSeconds: number;
    /**
     * Song-time bounds of the clip in an offline render. Playback compares a
     * beat because its transport publishes one; the offline clock only has
     * integrated song seconds, so the publisher supplies the same range there.
     */
    startSongSeconds?: number;
    endSongSeconds?: number;
    blobs: KneadClipBlob[];
    /**
     * Per-clip pitch-correction settings, carried in the whole `KneadClipState`
     * record that `syncKneadState` ships over this port and read from that
     * payload.
     */
    retuneSpeedMs?: number;
    formantPreserve?: boolean;
};

/**
 * Fallbacks for a clip record that predates these fields, matching the clip seed
 * and the editor's own defaults so a reloaded project renders what its panel
 * shows.
 */
const DEFAULT_RETUNE_SPEED_MS = 25;
const DEFAULT_FORMANT_PRESERVE = true;

type KneadMsg =
    | { type: 'init'; transportSAB?: SharedArrayBuffer }
    | { type: 'update-state'; clips: Record<string, KneadClip> }
    | { type: 'offline-clock'; offsetSeconds: number }
    | { type: 'param'; name: string; value: number }
    | { type: 'bypass'; bypassed: boolean }
    | { type: typeof REPORT_LATENCY_MESSAGE_TYPE };

// Transport SAB layout, kept in lockstep with the app-side writer: the eight f64
// data fields are guarded by a seqlock counter in the Int32 view; the reader
// retries while the counter is odd (write in progress) or changes across the
// read, so it never consumes a snapshot torn across the field writes.
const TRANSPORT_BEAT_F64 = 0;
const TRANSPORT_IS_PLAYING_F64 = 5;
const TRANSPORT_POSITION_SECONDS_F64 = 8;
const TRANSPORT_SEQ_I32 = 14;
// Bound the seqlock retry so a misbehaving writer can never hang the RT thread;
// on exhaustion the reader falls back to the (possibly torn, but bounded) last
// sample rather than spinning forever.
const TRANSPORT_SEQ_MAX_RETRIES = 8;

/**
 * Samples the bypass crossfade takes, each way.
 *
 * 64 at 48 kHz is 1.33 ms — short enough that the toggle still reads as
 * instant, long enough to remove the discontinuity between the dry signal and
 * the wet one 2047 samples behind it. Half a block, so a toggle completes
 * inside one `process` call and never straddles a quantum boundary.
 */
const BYPASS_FADE_SAMPLES = 64;

function sampleAt(channel: Float32Array | undefined, frame: number): number {
    if (!channel) {
        return 0;
    }
    return channel[frame] ?? 0;
}

class KneadProcessor extends AudioWorkletProcessor {
    _instance: KneadRuntimeInstance | null = null;
    _memory: WebAssembly.Memory | null = null;
    _ready = false;
    _clock = createWorkletFrameClock();
    _faulted = false;
    _processFault = createProcessFault();
    _bypassed = false;
    /**
     * Where the bypass crossfade currently sits: 0 fully wet, 1 fully dry.
     *
     * A separate value from {@link _bypassed} because the flag flips on a port
     * message and the mix has to travel there over {@link BYPASS_FADE_SAMPLES},
     * on both edges. At rest it equals the flag, and the dry path is then
     * bit-exact rather than scaled by a gain of 1.
     */
    _bypassRamp = 0;

    _transportSAB: SharedArrayBuffer | null = null;
    _transportView: Float64Array | null = null;
    _transportSeqView: Int32Array | null = null;
    _offlineClock = false;
    _offlineSongTimeOffsetSeconds = 0;

    _clips: Record<string, KneadClip> = {};
    _restGate = new EffectRestGate();
    _glide = new KneadGlideTracker(sampleRate);

    get isResting(): boolean {
        return this._restGate.isResting;
    }

    get restedBlocks(): number {
        return this._restGate.restedBlocks;
    }

    get appliedShift(): number {
        return this._glide.appliedShift;
    }

    // RT-safe WASM-memory views: each rebuilds itself only when its own backing
    // buffer, pointer, or length changes, so a memory.grow() buffer-identity
    // change invalidates every view independently. Per-view keying makes a
    // partial invalidation (new output views, stale input views) unrepresentable.
    _inLeftView = new WasmView();
    _inRightView = new WasmView();
    _outLeftView = new WasmView();
    _outRightView = new WasmView();

    constructor(...args: unknown[]) {
        super();
        let wasmModule = resolveProcessorWasmModule(args[0]);
        this.port.onmessage = (event: MessageEvent<KneadMsg>) => {
            const msg = event.data;
            try {
                if (msg.type === 'init') {
                    if (this._ready) {
                        return;
                    }
                    if (!wasmModule) {
                        throw new TypeError('KneadProcessor requires a compiled WASM module');
                    }
                    this._initWasm(wasmModule, msg.transportSAB ?? null);
                    wasmModule = null;
                } else if (msg.type === 'update-state') {
                    this._clips = msg.clips;
                    this._restGate.wake();
                } else if (msg.type === 'offline-clock') {
                    this._offlineClock = true;
                    this._offlineSongTimeOffsetSeconds = msg.offsetSeconds;
                } else if (msg.type === 'param' && this._instance !== null && this._ready && !this._faulted) {
                    applyKneadParam(this._instance, msg.name, msg.value);
                    this._restGate.wake();
                } else if (msg.type === 'bypass') {
                    this._bypassed = msg.bypassed;
                    this._restGate.wake();
                } else if (msg.type === REPORT_LATENCY_MESSAGE_TYPE) {
                    this._reportLatency();
                }
            } catch (error) {
                // Same policy as the process() catch below. A throw at the wasm
                // boundary may leave the instance trapped, and a trap carries no
                // message, so it cannot be told apart from a recoverable error.
                // Report it and stop handing the instance work.
                console.error('KneadProcessor error:', error);
                this._faulted = true;
                this.port.postMessage({ type: 'error', message: String(error) });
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

    _initWasm(wasmModule: WebAssembly.Module, transportSAB: SharedArrayBuffer | null): void {
        const wasmExports = initSync({ module: wasmModule });
        this._memory = wasmExports.memory;
        this._instance = new KneadInstance(sampleRate);
        this._transportSAB = transportSAB;
        if (transportSAB) {
            this._transportView = new Float64Array(transportSAB);
            this._transportSeqView = new Int32Array(transportSAB);
        }
        this._ready = true;
        // Knead buffers a whole analysis frame before it emits anything, so it
        // delays its track unconditionally — at zero shift too. Report that delay
        // on the ready handshake so PDC can offset the track instead of leaving
        // the vocal behind the mix.
        this.port.postMessage({ type: 'ready', latency: this._instance.get_latency_samples() });
    }

    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
        const blockStartFrame = advanceWorkletFrameClock(this._clock, currentFrame, WORKLET_RENDER_QUANTUM_FRAMES);
        const input = inputs[0];
        const output = outputs[0];

        if (!this._ready || this._faulted || !output || output.length === 0) {
            if (input && output) {
                this._passthrough(input, output);
            }
            return true;
        }

        const in0 = input?.[0];
        const disconnected = !input || input.length === 0;
        const frames = in0?.length ?? output[0]?.length;
        if ((!in0 && !disconnected) || frames === undefined) {
            return true;
        }

        // Resolve current temporal position
        let currentShiftSemitones = 0;
        let currentRetuneSpeedMs = DEFAULT_RETUNE_SPEED_MS;
        let currentFormantPreserve = DEFAULT_FORMANT_PRESERVE;
        let currentBeat = 0;
        let songTimeSeconds = 0;
        let isPlaying = false;
        let selectBySongSeconds = false;
        if (this._transportView && this._transportSeqView) {
            const view = this._transportView;
            const seq = this._transportSeqView;

            // Seqlock read: sample the three transport fields between two reads of
            // the sequence counter. If the counter was odd (a write was mid-flight)
            // or moved between the two reads, the snapshot is torn — retry. A bound
            // keeps the RT thread from spinning if the writer misbehaves.
            //
            // The beat locates the playhead among the clips, which are placed in
            // beats; the song seconds beside it are what the blob windows are
            // measured in. Both come from the same snapshot, so they can never
            // describe different instants.
            for (let attempt = 0; attempt <= TRANSPORT_SEQ_MAX_RETRIES; attempt++) {
                const before = Atomics.load(seq, TRANSPORT_SEQ_I32);
                currentBeat = view[TRANSPORT_BEAT_F64] ?? 0;
                songTimeSeconds = view[TRANSPORT_POSITION_SECONDS_F64] ?? 0;
                isPlaying = (view[TRANSPORT_IS_PLAYING_F64] ?? 0) > 0.5;
                const after = Atomics.load(seq, TRANSPORT_SEQ_I32);
                if (before === after && (before & 1) === 0) {
                    break;
                }
            }
        } else if (this._offlineClock) {
            // The offline chain has no transport snapshot to read. Its publisher
            // supplies the song clock at this worklet's input, which is the same
            // clock playback's transport reports for the scheduled material.
            isPlaying = true;
            selectBySongSeconds = true;
            songTimeSeconds = blockStartFrame / sampleRate + this._offlineSongTimeOffsetSeconds;
        }

        if (isPlaying) {
            let activeClip: KneadClip | null = null;
            for (const clipId in this._clips) {
                const clip = this._clips[clipId];
                if (!clip) {
                    continue;
                }
                if (selectBySongSeconds) {
                    const startSongSeconds = clip.startSongSeconds;
                    const endSongSeconds = clip.endSongSeconds;
                    if (
                        typeof startSongSeconds === 'number' &&
                        typeof endSongSeconds === 'number' &&
                        Number.isFinite(startSongSeconds) &&
                        Number.isFinite(endSongSeconds) &&
                        songTimeSeconds >= startSongSeconds &&
                        songTimeSeconds <= endSongSeconds
                    ) {
                        activeClip = clip;
                        break;
                    }
                } else if (currentBeat >= clip.startBeat && currentBeat <= clip.endBeat) {
                    activeClip = clip;
                    break;
                }
            }

            if (activeClip) {
                // Clip-wide settings, resolved whether or not a blob is
                // under the playhead: the retune glide has to keep its
                // time constant while it unwinds off the end of a blob,
                // which is exactly where the shift target has gone to 0.
                const retuneSpeedMs = activeClip.retuneSpeedMs;
                if (typeof retuneSpeedMs === 'number' && Number.isFinite(retuneSpeedMs)) {
                    currentRetuneSpeedMs = retuneSpeedMs;
                }
                if (typeof activeClip.formantPreserve === 'boolean') {
                    currentFormantPreserve = activeClip.formantPreserve;
                }

                // A subtraction, not a conversion: both endpoints were
                // integrated through the tempo map by the main thread.
                // Dividing the beat by the tempo in force is right only
                // while the span holds no tempo change, and re-integrating
                // the map here would put a second implementation of the
                // scheduler's clock on the audio thread, free to drift from
                // it. A record arriving without `startSeconds` yields NaN,
                // which fails every blob comparison below and shifts
                // nothing — the flat conversion is not a fallback, it is
                // the defect.
                const clipTimeSeconds = songTimeSeconds - activeClip.startSeconds;

                // Explicit loop rather than Array.prototype.find: the arrow
                // passed to find() is a fresh closure allocation per render
                // quantum, which the RT audio thread must avoid.
                let blob: KneadClipBlob | null = null;
                const blobs = activeClip.blobs;
                for (let index = 0; index < blobs.length; index++) {
                    const candidate = blobs[index];
                    if (candidate && clipTimeSeconds >= candidate.startTime && clipTimeSeconds <= candidate.endTime) {
                        blob = candidate;
                        break;
                    }
                }

                if (blob) {
                    // originalPitchCenterCents is absent from the persisted clip
                    // blob schema, so after a project reload it rehydrates as
                    // undefined. A bare subtraction would yield NaN and silently
                    // corrupt the shift; fall back to the current center (zero
                    // shift) when the original is not finite.
                    const originalCents = blob.originalPitchCenterCents;
                    const baseCents = Number.isFinite(originalCents) ? originalCents : blob.pitchCenterCents;
                    const centsDelta = blob.pitchCenterCents - baseCents;
                    currentShiftSemitones = centsDelta / 100;
                }
            }
        }

        try {
            const inst = this._instance;
            const mem = this._memory?.buffer;
            if (!inst || !mem) {
                return true;
            }

            const holdoverFrames = this._holdoverFrames(inst, currentShiftSemitones);
            const inputSilent = isBlockSilent(in0, input?.[1] ?? in0, frames);
            if (this._restGate.skipIfSilent(holdoverFrames, inputSilent, output)) {
                return true;
            }

            // Order matters: the retune speed decides how the shift written on
            // the next line is approached, so it must be current before the
            // target moves. Both are cheap setters on the instance, written
            // every quantum rather than diffed — a diff would need per-field
            // state that buys nothing over two field writes.
            inst.set_retune_speed_ms?.(currentRetuneSpeedMs);
            inst.set_formant_preserve?.(currentFormantPreserve);
            inst.set_shift_semitones?.(currentShiftSemitones);

            const inputLeftPtr = inst.get_input_left_ptr();
            const inputRightPtr = inst.get_input_right_ptr();

            const leftInput = this._inLeftView.get(mem, inputLeftPtr, frames);
            const rightInput = this._inRightView.get(mem, inputRightPtr, frames);
            if (in0) {
                leftInput.set(in0);
                rightInput.set(input?.[1] ?? in0);
            } else {
                leftInput.fill(0);
                rightInput.fill(0);
            }

            const resultPtr = inst.process(frames);
            this._glide.advance(frames, inst.get_latency_samples() + 1, currentShiftSemitones, currentRetuneSpeedMs);

            // Re-read the live buffer AFTER process(): a Rust-side allocation can
            // grow the linear memory mid-call and detach the pre-call `mem`, so the
            // output views must map the post-grow buffer. Building them over the
            // stale `mem` reads detached (zero) memory. The input views above are
            // keyed on the buffer they were built over, so the next quantum re-reads
            // `memory.buffer`, sees the new identity, and rebuilds them — no
            // separate invalidation bookkeeping to keep in step.
            const outMem = this._memory?.buffer ?? mem;
            // Older wasm binaries predate get_right_ptr; mirror left into the
            // right output there rather than faulting.
            const resultRightPtr = inst.get_right_ptr?.();

            const wasmOutL = this._outLeftView.get(outMem, resultPtr, frames);
            const wasmOutR =
                resultRightPtr === undefined ? wasmOutL : this._outRightView.get(outMem, resultRightPtr, frames);

            const outputQuiet = isOutputQuiet(wasmOutL, wasmOutR, frames);
            this._restGate.recordProcessed(holdoverFrames, inputSilent && outputQuiet, frames);

            // Bypass swaps the OUTPUT only — the engine above has already been
            // handed this quantum's input and has advanced its state until quiet.
            if (this._bypassed && this._bypassRamp >= 1) {
                this._bypassedPassthrough(input, output);
                return true;
            }

            this._applyBypassCrossfade(input, output, wasmOutL, wasmOutR);
        } catch {
            this._faulted = true;
            reportProcessFault(this.port, this._processFault, this._clock.frame, 'process-failed');
            if (input) {
                this._passthrough(input, output);
            }
        }

        return true;
    }

    _holdoverFrames(inst: KneadRuntimeInstance, shiftSemitones: number): number {
        if (this._glide.isUnwinding(shiftSemitones) || this._bypassRamp !== (this._bypassed ? 1 : 0)) {
            return ALWAYS_ACTIVE_HOLDOVER;
        }
        return inst.get_latency_samples() + Math.ceil(Math.max(1, sampleRate) * 0.25);
    }

    _bypassedPassthrough(input: Float32Array[] | undefined, output: Float32Array[]): void {
        if (input && input.length > 0) {
            this._passthrough(input, output);
            return;
        }
        fillSilentChannels(output);
    }

    _applyBypassCrossfade(
        input: Float32Array[] | undefined,
        output: Float32Array[],
        wasmOutL: Float32Array,
        wasmOutR: Float32Array
    ): void {
        const frames = wasmOutL.length;
        const in0 = input?.[0];
        const in1 = input?.[1] ?? in0;
        const target = this._bypassed ? 1 : 0;
        const out0 = output[0];
        const out1 = output[1];
        for (let frame = 0; frame < frames; frame++) {
            if (this._bypassRamp !== target) {
                const step = 1 / BYPASS_FADE_SAMPLES;
                this._bypassRamp =
                    target > this._bypassRamp
                        ? Math.min(target, this._bypassRamp + step)
                        : Math.max(target, this._bypassRamp - step);
            }
            const dryGain = Math.sin((this._bypassRamp * Math.PI) / 2);
            const wetGain = Math.cos((this._bypassRamp * Math.PI) / 2);
            if (out0) {
                out0[frame] = sampleAt(wasmOutL, frame) * wetGain + sampleAt(in0, frame) * dryGain;
            }
            if (out1) {
                out1[frame] = sampleAt(wasmOutR, frame) * wetGain + sampleAt(in1, frame) * dryGain;
            }
        }
    }

    _passthrough(input: Float32Array[], output: Float32Array[]): void {
        for (let ch = 0; ch < Math.min(input.length, output.length); ch++) {
            const inCh = input[ch];
            const outCh = output[ch];
            if (inCh && outCh) {
                outCh.set(inCh);
            }
        }
    }
}

registerProcessor('knead-processor', KneadProcessor);
