/**
 * FermenterNode — AudioWorkletNode wrapper for the Fermenter synthesizer.
 *
 * Creates and manages the WASM-powered worklet. Provides noteOn/noteOff/setParam
 * methods that forward via MessagePort. Caches the compiled WASM module and worklet registration.
 *
 * Telemetry (peaks + oscilloscope) comes back through a SAB slot, not the port
 * (audit RT-3) — the worklet publishes under the shared seqlock and this node
 * polls it, so the render thread neither allocates nor sends a message.
 */

import { raceAbortSignal } from '#/infra/audioWorklet/raceAbortSignal';
import { requestWorkletReady } from '#/infra/audioWorklet/requestWorkletReady';
import { createReadyHandshake, ensureWorkletRegistered, fetchWasmModule } from '#/infra/audioWorklet/workletInitShared';
import { INIT_SAB_MESSAGE_TYPE } from '#/infra/audioWorklet/workletPortMessages';
import { logger } from '#/infra/logger/appLogger';

import { STEREO_CHANNEL_COUNT } from '../models/ChannelLaw';
import { FERMENTER_AUTOMATION_PARAM_IDS } from '../models/FermenterAutomationParams';
import {
    FERMENTER_OFFLINE_NOTES_ADMITTED,
    type AdmitFermenterOfflineNotes,
    type FermenterNoteMessage,
    type FermenterOfflineNote,
} from '../models/FermenterOfflineNotes';
import { isOfflineAudioContext } from '../transformers/isOfflineAudioContext';
import fermenterProcessorUrl from '../worklets/fermenterProcessor.ts?worker&url';

import {
    createTelemetryReader,
    createWideTelemetrySlot,
    FERMENTER_IDX,
    FERMENTER_SCOPE_SAMPLES,
    FERMENTER_SLOT_FLOATS,
    TELEMETRY_SEQ_IDX,
    type TelemetrySlot,
} from './telemetryAllocator';

import type { AudioProcessorLifecycleState } from '../models/AudioEngineState';

const DEFAULT_WASM_URL = '/wasm/daw-dsp/daw_dsp_bg.wasm';

/**
 * Re-exported from `models/FermenterAutomationParams` so this node stays the
 * single import site for consumers, while the table itself lives where the
 * AudioWorklet processor may also read it — `services/` cannot import
 * `engine/`, and the worklet's ordinal guard has to be *derived* from this
 * table rather than restate its length. See that file for the ordinal contract.
 */
export { FERMENTER_AUTOMATION_PARAM_IDS };

type OfflineAutomationSegment = {
    startFrame: number;
    endFrame: number;
    startValue: number;
    endValue: number;
};

export type FermenterTelemetryData = {
    peakL: number;
    peakR: number;
    scopeBuffer: Float32Array;
    activeVoices: number | undefined;
};

/**
 * Slot floats → telemetry snapshot. Pure, so the seqlock reader may re-run it on
 * retry. The waveform is copied out of shared memory into a fresh array rather
 * than handed out as a view: consumers keep the reference (the store holds it
 * until the next publish and selects on identity), and a live view would be
 * rewritten underneath them by the next render-thread publish.
 */
function projectFermenterTelemetry(view: Float32Array): FermenterTelemetryData {
    const scopeBuffer = new Float32Array(FERMENTER_SCOPE_SAMPLES);
    for (let index = 0; index < FERMENTER_SCOPE_SAMPLES; index++) {
        scopeBuffer[index] = view[FERMENTER_IDX.scopeBase + index] ?? 0;
    }
    const encodedVoices = view[FERMENTER_IDX.activeVoices] ?? 0;
    return {
        peakL: view[FERMENTER_IDX.peakL] ?? 0,
        peakR: view[FERMENTER_IDX.peakR] ?? 0,
        scopeBuffer,
        activeVoices: encodedVoices === 0 ? undefined : encodedVoices - 1,
    };
}

function projectFermenterLifecycle(view: Float32Array): AudioProcessorLifecycleState | null {
    switch (view[FERMENTER_IDX.lifecycle]) {
        case 0:
            return 'continue';
        case 1:
            return 'continueIfNotQuiet';
        case 2:
            return 'tail';
        case 3:
            return 'sleep';
        case undefined:
            return null;
        default:
            return null;
    }
}

export type FermenterNodeResult = {
    workletNode: AudioWorkletNode;
    noteOn: (note: number, velocity: number, sampleFrame?: number, channel?: number) => void;
    noteOff: (note: number, sampleFrame?: number, channel?: number) => void;
    noteExpression: (
        note: number,
        channel: number,
        bendSemitones: number,
        pressure: number,
        slide: number,
        sampleFrame?: number
    ) => void;
    allNotesOff: () => void;
    setParam: (name: string, value: number | number[], sampleFrame?: number) => void;
    acceptsScheduledParam?: (name: string) => boolean;
    scheduleParam?: (name: string, segments: readonly OfflineAutomationSegment[]) => void;
    setPatch: (patch: Record<string, unknown>) => void;
    setBypass: (bypassed: boolean) => void;
    processorLifecycle: () => AudioProcessorLifecycleState | null;
    onTelemetry: (callback: (data: FermenterTelemetryData) => void) => void;
    connect: (dest: AudioNode) => void;
    disconnect: () => void;
    destroy: () => void;
    ready: Promise<Record<string, unknown>>;
    admitOfflineNotes?: (signal: AbortSignal) => Promise<void>;
};

export function isFermenterDevice(deviceType: string): boolean {
    return deviceType === 'fermenter';
}

function postWorkletDispose(port: MessagePort): void {
    try {
        port.postMessage({ type: 'dispose' });
    } catch (error) {
        logger.warn('FermenterNode failed to post worklet dispose message:', error);
    }
}

/**
 * Create a Fermenter AudioWorkletNode.
 *
 * Resumes the AudioContext if suspended (worklet processors only run when active).
 * Caches the compiled WASM module across calls. Await `result.ready` before sending MIDI.
 */
export async function createFermenterNode(
    ctx: BaseAudioContext,
    wasmUrl?: string,
    onFault?: (message: string) => void,
    signal?: AbortSignal
): Promise<FermenterNodeResult> {
    if (ctx instanceof AudioContext && ctx.state === 'suspended') {
        await raceAbortSignal(ctx.resume(), signal);
    }

    await raceAbortSignal(ensureWorkletRegistered(ctx, fermenterProcessorUrl), signal);
    const wasmLease = await raceAbortSignal(
        fetchWasmModule({ ctx, bundleId: 'daw-dsp', url: wasmUrl ?? DEFAULT_WASM_URL, signal }),
        signal
    );

    signal?.throwIfAborted();

    const schedulingMode = isOfflineAudioContext(ctx) ? 'offline' : 'live';
    let node: AudioWorkletNode;
    try {
        node = new AudioWorkletNode(ctx, 'fermenter-processor', {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [STEREO_CHANNEL_COUNT],
            channelCount: STEREO_CHANNEL_COUNT,
            channelCountMode: 'explicit',
            processorOptions: { wasmModule: wasmLease.module, schedulingMode },
        });
        wasmLease.commit();
    } catch (error) {
        wasmLease.release();
        throw error;
    }

    const offlineLifetime = schedulingMode === 'offline' ? new AbortController() : null;
    let offlineNotes: FermenterOfflineNote[] | null = offlineLifetime ? [] : null;

    function postNote(note: FermenterNoteMessage): void {
        if (isNodeStopped() || portClosed) {
            return;
        }
        if (offlineLifetime === null) {
            postControlMessage(note);
            return;
        }
        if (offlineNotes === null) {
            throw new Error('Fermenter offline note plan is closed');
        }
        offlineNotes.push({ ...note, sampleFrame: note.sampleFrame ?? 0 });
    }

    async function admitOfflineNotes(signal: AbortSignal): Promise<void> {
        if (offlineLifetime === null || offlineNotes === null) {
            throw new Error('Fermenter offline note plan is closed');
        }
        const request: AdmitFermenterOfflineNotes = {
            type: 'admit-offline-fermenter-notes',
            notes: offlineNotes.sort((left, right) => left.sampleFrame - right.sampleFrame),
        };
        offlineNotes = null;
        await requestWorkletReady(node, request, 'Fermenter offline note admission', {
            signal: AbortSignal.any([signal, offlineLifetime.signal]),
            readyMessageType: FERMENTER_OFFLINE_NOTES_ADMITTED,
        });
    }

    let bypassed = false;

    // Fermenter's scope waveform (128 floats) does not fit the pooled 32-float
    // telemetry slot, so it owns a wide one. Unlike Gluten/Scoring this is NOT a
    // hard requirement: without cross-origin isolation there is no SAB, the
    // worklet skips its publish, and the device still plays — only the scope and
    // peak meters stay flat. Failing the flagship instrument over a meter would
    // be a worse trade than the previous port-based path allowed.
    let slot: TelemetrySlot | null = createWideTelemetrySlot({
        floats: FERMENTER_SLOT_FLOATS,
        deviceName: 'Fermenter',
    });
    let telemetryRafId: number | null = null;
    let runtimeFaulted = false;
    let destroyed = false;
    let portClosed = false;

    function isNodeStopped(): boolean {
        return destroyed || runtimeFaulted;
    }

    function cancelTelemetryPoll(): void {
        if (telemetryRafId !== null) {
            cancelAnimationFrame(telemetryRafId);
            telemetryRafId = null;
        }
    }

    function postControlMessage(message: Record<string, unknown>): void {
        if (isNodeStopped() || portClosed) {
            return;
        }
        node.port.postMessage(message);
    }

    const closePort = (): void => {
        if (portClosed) {
            return;
        }
        portClosed = true;
        node.onprocessorerror = null;
        node.port.onmessage = null;
        node.port.close();
    };

    const handleTerminalFault = (message: string, reportToOwner: boolean): void => {
        if (isNodeStopped()) {
            return;
        }
        runtimeFaulted = true;
        offlineLifetime?.abort(new Error(message));
        offlineNotes = null;
        cancelTelemetryPoll();
        slot = null;
        closePort();
        if (reportToOwner) {
            logger.warn('FermenterNode runtime fault (processor terminated):', message);
            try {
                onFault?.(message);
            } catch (callbackError) {
                logger.error(new Error('FermenterNode runtime-failure callback failed', { cause: callbackError }));
            }
        }
    };

    if (slot) {
        node.port.postMessage({ type: INIT_SAB_MESSAGE_TYPE, sab: slot.sab, byteOffset: slot.byteOffset });
    }
    const lifecycleReader = slot ? createTelemetryReader({ slot, project: projectFermenterLifecycle }) : null;
    let lastLifecycle: AudioProcessorLifecycleState | null = null;

    const handshake = createReadyHandshake({ pluginName: 'FermenterNode' });
    node.port.onmessage = (event: MessageEvent) => {
        const outcome = handshake.onMessage(event);
        const data: unknown = event.data;
        if (data && typeof data === 'object' && 'type' in data && data.type === 'error') {
            const message = 'message' in data ? String(data.message) : 'Unknown error';
            handleTerminalFault(message, outcome === 'late');
        }
    };
    node.onprocessorerror = () => {
        const message = 'FermenterNode worklet processor failed';
        const outcome = handshake.reject(new Error(message));
        handleTerminalFault(message, outcome === 'late');
    };
    const readyPromise = handshake.promise;
    // Observe rejections triggered by teardown before any caller attaches a handler,
    // without consuming the rejection for callers awaiting `result.ready`.
    void readyPromise.catch(() => undefined);

    node.port.postMessage({ type: 'init' });

    return {
        workletNode: node,
        noteOn(note: number, velocity: number, sampleFrame?: number, channel?: number) {
            if (!bypassed && note >= 0 && note < 128) {
                postNote({
                    type: 'noteOn',
                    note,
                    velocity: Math.min(127, Math.max(0, velocity)),
                    sampleFrame,
                    channel,
                });
            }
        },
        // `channel` narrows the release to one MPE member channel; omit it
        // and every voice at that pitch is released, as before.
        noteOff(note: number, sampleFrame?: number, channel?: number) {
            postNote({ type: 'noteOff', note, sampleFrame, channel });
        },
        noteExpression(
            note: number,
            channel: number,
            bendSemitones: number,
            pressure: number,
            slide: number,
            sampleFrame?: number
        ) {
            // MPE per-note expression (audit MD-2). Bypass gates new notes but
            // not expression on voices already sounding, matching noteOff.
            if (note < 0 || note > 127) {
                return;
            }
            if (!Number.isFinite(bendSemitones) || !Number.isFinite(pressure) || !Number.isFinite(slide)) {
                return;
            }
            postNote({
                type: 'noteExpression',
                note,
                channel,
                bendSemitones,
                pressure,
                slide,
                sampleFrame,
            });
        },
        allNotesOff() {
            // Single-message voice release the Fermenter worklet honors: drops
            // queued notes and releases all held voices. Called by the
            // transport-stop path and by TrackNode.updateBypass on bypass entry
            // (TrackNode owns bypass-entry release semantics).
            if (offlineNotes !== null) {
                offlineNotes.length = 0;
            }
            postControlMessage({ type: 'allNotesOff' });
        },
        setParam(name: string, value: number | number[], sampleFrame?: number) {
            if (Array.isArray(value) || Number.isFinite(value)) {
                postControlMessage({ type: 'param', name, value, sampleFrame });
            }
        },
        acceptsScheduledParam(name: string) {
            return Object.hasOwn(FERMENTER_AUTOMATION_PARAM_IDS, name);
        },
        scheduleParam(name: string, segments: readonly OfflineAutomationSegment[]) {
            const paramId = Object.hasOwn(FERMENTER_AUTOMATION_PARAM_IDS, name)
                ? FERMENTER_AUTOMATION_PARAM_IDS[name]
                : undefined;
            const valid =
                paramId !== undefined &&
                Number.isInteger(paramId) &&
                segments.length > 0 &&
                segments.every(
                    (segment) =>
                        Number.isInteger(segment.startFrame) &&
                        Number.isInteger(segment.endFrame) &&
                        segment.startFrame >= 0 &&
                        segment.endFrame >= segment.startFrame &&
                        Number.isFinite(segment.startValue) &&
                        Number.isFinite(segment.endValue)
                );
            if (valid) {
                postControlMessage({ type: 'paramAutomation', paramId, segments });
            }
        },
        setPatch(patch: Record<string, unknown>) {
            postControlMessage({ type: 'patch', patch });
        },
        setBypass(state: boolean) {
            // Only gates *new* noteOn. Releasing voices already held on bypass
            // entry is owned by TrackNode.updateBypass via controller.allNotesOff.
            bypassed = state;
        },
        processorLifecycle() {
            if (isNodeStopped() || !slot || !lifecycleReader) {
                return null;
            }
            const before = Atomics.load(slot.seqView, TELEMETRY_SEQ_IDX);
            if (before === 0 || (before & 1) !== 0) {
                return lastLifecycle;
            }
            const lifecycle = lifecycleReader();
            const after = Atomics.load(slot.seqView, TELEMETRY_SEQ_IDX);
            if (before !== after || (after & 1) !== 0) {
                return lastLifecycle;
            }
            lastLifecycle = lifecycle;
            return lifecycle;
        },
        onTelemetry(cb: (data: FermenterTelemetryData) => void) {
            cancelTelemetryPoll();
            if (isNodeStopped() || !slot) {
                return;
            }
            // Read under the slot seqlock (audit RT-2): peaks and the 128 waveform
            // samples are published as one block, so a raw read could pair a new
            // peak with a half-overwritten waveform. Built once, outside the poll,
            // since it retains the last consistent snapshot.
            const readTelemetry = createTelemetryReader({ slot, project: projectFermenterTelemetry });
            const seqView = slot.seqView;
            // The worklet publishes every ~46 ms but rAF fires every ~16 ms. Emit
            // only when the generation counter has moved, so downstream keeps the
            // one-callback-per-publish cadence the port delivered instead of
            // re-broadcasting (and re-rendering) the same waveform three times.
            //
            // Only *settled* (even) generations advance the gate. A poll can land
            // mid-publish and sample the odd value; storing that would desync the
            // gate by one, so the same publish would emit twice — once on the odd
            // sample and again when the counter settles to the next even value.
            // Skipping odd samples costs nothing: the publish that is in flight
            // lands in the next frame, ~16 ms later.
            let lastGeneration: number | null = null;
            const poll = () => {
                if (isNodeStopped()) {
                    telemetryRafId = null;
                    return;
                }
                const generation = Atomics.load(seqView, TELEMETRY_SEQ_IDX);
                const settled = (generation & 1) === 0;
                if (settled && generation !== lastGeneration) {
                    const snapshot = readTelemetry();
                    if (snapshot.activeVoices !== undefined) {
                        lastGeneration = generation;
                        cb(snapshot);
                    }
                }
                telemetryRafId = isNodeStopped() ? null : requestAnimationFrame(poll);
            };
            telemetryRafId = requestAnimationFrame(poll);
        },
        connect(dest: AudioNode) {
            node.connect(dest);
        },
        disconnect() {
            try {
                node.disconnect();
            } catch {
                /* already disconnected */
            }
        },
        destroy() {
            if (destroyed) {
                return;
            }
            destroyed = true;
            offlineLifetime?.abort(new Error('Fermenter offline processor was disposed'));
            offlineNotes = null;
            cancelTelemetryPoll();
            // A wide slot owns its SharedArrayBuffer outright and has no index in
            // the pooled allocator — dropping the reference is the whole release.
            slot = null;
            handshake.reject(new Error('FermenterNode destroyed before ready'));
            try {
                node.disconnect();
            } catch {
                // ignore
            }
            if (!portClosed && !runtimeFaulted) {
                // Signal the 0-input worklet to return `false` from `process()`
                // before closing the port, or it stays alive on the audio thread.
                node.onprocessorerror = null;
                node.port.onmessage = null;
                postWorkletDispose(node.port);
            }
            closePort();
        },
        ready: readyPromise,
        admitOfflineNotes: offlineLifetime ? admitOfflineNotes : undefined,
    };
}
