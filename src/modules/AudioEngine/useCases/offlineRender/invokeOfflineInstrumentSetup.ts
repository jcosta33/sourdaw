import { getAudioDeviceRuntimeSink, type CapturedOfflineInstrument } from '../../engine/audioDeviceRuntimeSink';
import { type Device } from '../../models/TrackViewTypes';

export type OfflineInstrumentSetupTarget = {
    device: Device;
    port: MessagePort;
    applyPatch?: (patch: Record<string, unknown>) => void;
    prepare?: CapturedOfflineInstrument;
};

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
        parameterValues: input.device.parameterValues,
        port: input.port,
        signal,
    };
    if (input.applyPatch) {
        sinkInput.applyPatch = input.applyPatch;
    }
    await getAudioDeviceRuntimeSink().prepareOfflineInstrument(sinkInput);
}
