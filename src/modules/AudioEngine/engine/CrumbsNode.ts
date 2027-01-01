/**
 * CrumbsNode — AudioWorkletNode wrapper for the Crumbs sampler/slicer engine.
 *
 * Creates and manages the WASM-powered worklet, forwarding note, parameter and
 * sample messages over the MessagePort.
 *
 * A worklet has no file API, so PCM is transferred in over the port instead
 * (`addSample`).
 */

import { raceAbortSignal } from '#/infra/audioWorklet/raceAbortSignal';
import { createReadyHandshake, ensureWorkletRegistered, fetchWasmModule } from '#/infra/audioWorklet/workletInitShared';
import { logger } from '#/infra/logger/appLogger';

import { STEREO_CHANNEL_COUNT } from '../models/ChannelLaw';
import { type CrumbsNoteOnOptions } from '../models/NoteInputRequests';
import crumbsProcessorUrl from '../worklets/crumbsProcessor.ts?worker&url';

const DEFAULT_WASM_URL = '/wasm/daw-dsp/daw_dsp_bg.wasm';

export type CrumbsNodeResult = {
    workletNode: AudioWorkletNode;
    /**
     * `(note, velocity, sampleFrame?, channelOrOptions?)` — the melodic slot order the
     * other pitched instruments publish: `bindMelodicNotes` and
     * `scheduleMidiNotes` through `crumbsControls`. It is *not* Toaster's pad
     * order (`pad, velocity, midiNote?, sampleFrame?`); writing that here fed
     * the MPE channel into `sampleFrame` and every scheduled note lost its
     * placement. A live source may give its channel and voice identity in the
     * last slot's object; a legacy channel stays numeric.
     */
    noteOn: (
        note: number,
        velocity: number,
        sampleFrame?: number,
        channelOrOptions?: number | CrumbsNoteOnOptions
    ) => void;
    noteOff: (note: number, sampleFrame?: number, channel?: number, voiceId?: number) => void;
    startPadAudition: (note: number, velocity: number) => (() => void) | undefined;
    allNotesOff: () => void;
    allSoundOff: () => void;
    setParam: (name: string, value: number) => void;
    setMode: (mode: string) => void;
    setBypass: (bypassed: boolean) => void;
    connect: (dest: AudioNode) => void;
    disconnect: () => void;
    destroy: () => void;
    ready: Promise<Record<string, unknown>>;
};

export function isCrumbsDevice(deviceType: string): boolean {
    // The catalog id carries the `builtin-` prefix. It is matched exactly
    // rather than by prefix, so the offline registry's
    // `builtin-` WebAudio arm keeps every other `builtin-*` id.
    return deviceType === 'builtin-crumbs';
}

/**
 * Create a Crumbs AudioWorkletNode.
 *
 * Resumes the AudioContext if suspended. Caches the compiled WASM module across calls.
 * Await `result.ready` before sending notes.
 *
 * `onFault` is invoked if the worklet posts a runtime-fault `error` message
 * after the ready handshake has settled (a WASM panic mid-playback). The
 * processor goes silent while the node stays alive, so callers use it to
 * reflect the fault into UI state.
 */
export async function createCrumbsNode(
    ctx: BaseAudioContext,
    wasmUrl?: string,
    onFault?: (message: string) => void,
    signal?: AbortSignal
): Promise<CrumbsNodeResult> {
    if (ctx instanceof AudioContext && ctx.state === 'suspended') {
        await raceAbortSignal(ctx.resume(), signal);
    }

    await raceAbortSignal(ensureWorkletRegistered(ctx, crumbsProcessorUrl), signal);
    const wasmLease = await raceAbortSignal(
        fetchWasmModule({ ctx, bundleId: 'daw-dsp', url: wasmUrl ?? DEFAULT_WASM_URL, signal }),
        signal
    );

    signal?.throwIfAborted();

    let node: AudioWorkletNode;
    try {
        node = new AudioWorkletNode(ctx, 'crumbs-processor', {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [STEREO_CHANNEL_COUNT],
            channelCount: STEREO_CHANNEL_COUNT,
            channelCountMode: 'explicit',
            processorOptions: { wasmModule: wasmLease.module },
        });
        wasmLease.commit();
    } catch (error) {
        wasmLease.release();
        throw error;
    }

    let bypassed = false;
    let destroyed = false;
    let nextAuditionId = 1;

    const handshake = createReadyHandshake({ pluginName: 'CrumbsNode' });
    node.port.onmessage = (event: MessageEvent<unknown>) => {
        const outcome = handshake.onMessage(event);
        if (
            outcome === 'late' &&
            event.data &&
            typeof event.data === 'object' &&
            'type' in event.data &&
            event.data.type === 'error'
        ) {
            const message = 'message' in event.data ? String(event.data.message) : 'Unknown error';
            logger.warn('CrumbsNode runtime fault (WASM panic — processor faulted):', message);
            onFault?.(message);
        }
    };
    const readyPromise = handshake.promise;

    node.port.postMessage({ type: 'init' });

    // Sample loading is driven by the Crumbs module (live registration, or
    // `prepareOfflineCrumbs` for a render). Nothing is loaded eagerly here:
    // which sample a device plays is project state, not a node default.

    const noteOn = (
        note: number,
        velocity: number,
        sampleFrame?: number,
        channelOrOptions?: number | CrumbsNoteOnOptions
    ): void => {
        if (!bypassed) {
            const message: {
                type: 'noteOn';
                note: number;
                velocity: number;
                sampleFrame?: number;
                channel?: number;
                voiceId?: number;
            } = { type: 'noteOn', note, velocity, sampleFrame };
            const channel = typeof channelOrOptions === 'number' ? channelOrOptions : channelOrOptions?.channel;
            const voiceId = typeof channelOrOptions === 'number' ? undefined : channelOrOptions?.voiceId;
            if (channel !== undefined) {
                message.channel = channel;
            }
            if (voiceId !== undefined) {
                message.voiceId = voiceId;
            }
            node.port.postMessage(message);
        }
    };

    const noteOff = (note: number, sampleFrame?: number, channel?: number, voiceId?: number): void => {
        const message: {
            type: 'noteOff';
            note: number;
            sampleFrame?: number;
            channel?: number;
            voiceId?: number;
        } = { type: 'noteOff', note, sampleFrame };
        if (channel !== undefined) {
            message.channel = channel;
        }
        if (voiceId !== undefined) {
            message.voiceId = voiceId;
        }
        node.port.postMessage(message);
    };

    const startPadAudition = (note: number, velocity: number): (() => void) | undefined => {
        if (bypassed || destroyed || nextAuditionId > 0xffff_ffff) {
            return undefined;
        }

        const auditionId = nextAuditionId++;
        node.port.postMessage({ type: 'padAuditionOn', note, velocity, auditionId });
        let released = false;
        return () => {
            if (!released && !destroyed) {
                released = true;
                node.port.postMessage({ type: 'padAuditionOff', auditionId });
            }
        };
    };

    const allNotesOff = (): void => {
        node.port.postMessage({ type: 'allNotesOff' });
    };

    const allSoundOff = (): void => {
        node.port.postMessage({ type: 'allSoundOff' });
    };

    const setParam = (name: string, value: number): void => {
        if (!Number.isFinite(value)) {
            return;
        }
        node.port.postMessage({ type: 'param', name, value });
    };

    const setMode = (mode: string): void => {
        node.port.postMessage({ type: 'mode', mode });
    };

    const setBypass = (b: boolean): void => {
        bypassed = b;
        node.port.postMessage({ type: 'bypass', bypassed: b });
    };

    const connect = (dest: AudioNode): void => {
        node.connect(dest);
    };

    const disconnect = (): void => {
        try {
            node.disconnect();
        } catch {
            // Already disconnected.
        }
    };

    const destroy = (): void => {
        if (destroyed) {
            return;
        }
        destroyed = true;
        node.port.postMessage({ type: 'dispose' });
        disconnect();
        node.port.close();
    };

    return {
        workletNode: node,
        noteOn,
        noteOff,
        startPadAudition,
        allNotesOff,
        allSoundOff,
        setParam,
        setMode,
        setBypass,
        connect,
        disconnect,
        destroy,
        ready: readyPromise,
    };
}
