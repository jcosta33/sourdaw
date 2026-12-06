import { getAudioDeviceRuntimeSink, type CapturedOfflineInstrument } from '../../engine/audioDeviceRuntimeSink';
import { type Device } from '../../models/TrackViewTypes';

export type OfflineInstrumentSetupTarget = {
    device: Device;
    port: MessagePort;
    applyPatch?: (patch: Record<string, unknown>) => void;
    prepare?: CapturedOfflineInstrument;
};

/**
 * The worklet port a module needs to talk to its own engine, or `null` for a
 * device that is not worklet-backed (built-in Web Audio graphs, and any
 * environment without `AudioWorkletNode` at all).
 */
export function resolveWorkletPort(node: AudioNode): MessagePort | null {
    if (typeof AudioWorkletNode === 'undefined') {
        return null;
    }
    if (!(node instanceof AudioWorkletNode)) {
        return null;
    }
    return node.port;
}

export function resolveCapturedOfflineSetup(
    instruments: ReadonlyMap<string, CapturedOfflineInstrument> | undefined,
    deviceId: string
): CapturedOfflineInstrument | undefined {
    if (instruments === undefined) {
        return undefined;
    }
    return (
        instruments.get(deviceId) ?? (() => Promise.reject(new Error(`Missing captured offline setup for ${deviceId}`)))
    );
}

export async function invokeOfflineInstrumentSetup(
    input: OfflineInstrumentSetupTarget,
    signal: AbortSignal
): Promise<void> {
    if (input.prepare) {
        const prepareInput: Parameters<CapturedOfflineInstrument>[0] = { port: input.port, signal };
        if (input.applyPatch) {
            prepareInput.applyPatch = input.applyPatch;
        }
        await input.prepare(prepareInput);
        return;
    }
    const sinkInput: Parameters<ReturnType<typeof getAudioDeviceRuntimeSink>['prepareOfflineInstrument']>[0] = {
        deviceId: input.device.id,
        deviceType: input.device.type,
        deviceState: input.device.deviceState,
        port: input.port,
        signal,
    };
    if (input.applyPatch) {
        sinkInput.applyPatch = input.applyPatch;
    }
    await getAudioDeviceRuntimeSink().prepareOfflineInstrument(sinkInput);
}
