import { type CapturedOfflineInstrument } from '../../engine/audioDeviceRuntimeSink';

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
