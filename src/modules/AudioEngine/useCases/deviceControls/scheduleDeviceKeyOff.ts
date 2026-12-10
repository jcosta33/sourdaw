import { readAudioEngine } from '../engineAccess/readAudioEngine';

export function scheduleDeviceKeyOff(
    trackId: string,
    deviceId: string,
    pitch: number,
    velocity: number,
    time?: number
): void {
    readAudioEngine().scheduleDeviceKeyOff(trackId, deviceId, pitch, velocity, time);
}
