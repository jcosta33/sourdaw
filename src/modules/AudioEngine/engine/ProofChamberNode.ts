/**
 * ProofChamberNode — AudioWorkletNode wrapper for the Dutch Oven reverb.
 * Stereo effect: audio in → reverb processing → audio out.
 */

import { raceAbortSignal } from '#/infra/audioWorklet/raceAbortSignal';
import { createReadyHandshake, ensureWorkletRegistered, fetchWasmModule } from '#/infra/audioWorklet/workletInitShared';

import { STEREO_CHANNEL_COUNT } from '../models/ChannelLaw';
import { PROOF_CHAMBER_AUTOMATION_PARAM_IDS } from '../models/ProofChamberAutomationParams';
import proofChamberProcessorUrl from '../worklets/proofChamberProcessor.ts?worker&url';

import { requestLatencyReport } from './requestLatencyReport';

const DEFAULT_WASM_URL = '/wasm/proof-chamber/proof_chamber_bg.wasm';

/**
 * Re-exported from `models/ProofChamberAutomationParams` so this node stays the
 * single import site for consumers, while the table itself lives where the
 * AudioWorklet processor may also read it — `services/` cannot import `engine/`,
 * and the worklet's ordinal guard has to be *derived* from this table rather
 * than restate its bound. See that file for the ordinal contract.
 */
export { PROOF_CHAMBER_AUTOMATION_PARAM_IDS };

type OfflineAutomationSegment = {
    startFrame: number;
    endFrame: number;
    startValue: number;
    endValue: number;
};

function holdBooleanAutomation(segments: readonly OfflineAutomationSegment[]): OfflineAutomationSegment[] {
    const held = segments.map((segment) => ({
        ...segment,
        endValue: segment.endFrame > segment.startFrame ? segment.startValue : segment.endValue,
    }));
    const last = segments.at(-1);
    if (last && last.endFrame > last.startFrame) {
        held.push({
            startFrame: last.endFrame,
            endFrame: last.endFrame,
            startValue: last.endValue,
            endValue: last.endValue,
        });
    }
    return held;
}

export type ProofChamberNodeResult = {
    workletNode: AudioWorkletNode;
    setParam: (name: string, value: number) => void;
    acceptsScheduledParam: (name: string) => boolean;
    scheduleParam: (name: string, segments: readonly OfflineAutomationSegment[]) => void;
    setBypass: (bypassed: boolean) => void;
    connect: (dest: AudioNode) => void;
    disconnect: () => void;
    destroy: () => void;
    ready: Promise<Record<string, unknown>>;
    /** The engine's latency in frames after every parameter already posted. */
    requestLatencySamples?: () => Promise<number>;
};

export function isProofChamberDevice(deviceType: string): boolean {
    return deviceType === 'dutch-oven';
}

export async function createProofChamberNode(
    ctx: BaseAudioContext,
    signal?: AbortSignal
): Promise<ProofChamberNodeResult> {
    if (ctx instanceof AudioContext && ctx.state === 'suspended') {
        await raceAbortSignal(ctx.resume(), signal);
    }

    await raceAbortSignal(ensureWorkletRegistered(ctx, proofChamberProcessorUrl), signal);
    const wasmLease = await raceAbortSignal(
        fetchWasmModule({ ctx, bundleId: 'proof-chamber', url: DEFAULT_WASM_URL, signal }),
        signal
    );

    signal?.throwIfAborted();

    let node: AudioWorkletNode;
    try {
        node = new AudioWorkletNode(ctx, 'proof-chamber-processor', {
            numberOfInputs: 1,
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

    const handshake = createReadyHandshake({ pluginName: 'ProofChamberNode' });
    node.port.onmessage = (event: MessageEvent) => {
        handshake.onMessage(event);
    };
    const readyPromise = handshake.promise;

    node.port.postMessage({ type: 'init' });

    const setParam = (name: string, value: number): void => {
        if (Number.isFinite(value)) {
            node.port.postMessage({ type: 'param', name, value });
        }
    };

    const acceptsScheduledParam = (name: string): boolean => {
        return Object.hasOwn(PROOF_CHAMBER_AUTOMATION_PARAM_IDS, name);
    };

    const scheduleParam = (name: string, segments: readonly OfflineAutomationSegment[]): void => {
        const paramId = Object.hasOwn(PROOF_CHAMBER_AUTOMATION_PARAM_IDS, name)
            ? PROOF_CHAMBER_AUTOMATION_PARAM_IDS[name]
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
            // The scheduler quantises each Boolean tick; interpolating between
            // those ticks would cross the DSP threshold before its event frame.
            const scheduled = name === 'freeze' || name === 'shimmer' ? holdBooleanAutomation(segments) : segments;
            node.port.postMessage({ type: 'paramAutomation', paramId, segments: scheduled });
        }
    };

    const setBypass = (bypassed: boolean): void => {
        node.port.postMessage({ type: 'bypass', bypassed });
    };

    const connect = (dest: AudioNode): void => {
        node.connect(dest);
    };

    const disconnect = (): void => {
        try {
            node.disconnect();
        } catch {
            /* already disconnected */
        }
    };

    const destroy = (): void => {
        disconnect();
        node.port.close();
    };

    return {
        workletNode: node,
        setParam,
        acceptsScheduledParam,
        scheduleParam,
        setBypass,
        connect,
        disconnect,
        destroy,
        ready: readyPromise,
        requestLatencySamples: () => requestLatencyReport(node.port, 'dutch-oven'),
    };
}
