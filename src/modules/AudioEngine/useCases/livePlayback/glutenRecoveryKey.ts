import { type AudioGraphDeviceParameterTarget } from '../../models/AudioGraphBackend';

export function glutenRecoveryKey(leaf: AudioGraphDeviceParameterTarget): string {
    return JSON.stringify([leaf.trackId, leaf.deviceId, leaf.parameterId]);
}
