import { readAudioEngine } from '../engineAccess/readAudioEngine';

export function scheduleDeviceKeyOn(
    trackId: string,
    deviceId: string,
    pitch: number,
    velocity: number,
    time?: number
): void {
    readAudioEngine().scheduleDeviceKeyOn(trackId, deviceId, pitch, velocity, time);
}
