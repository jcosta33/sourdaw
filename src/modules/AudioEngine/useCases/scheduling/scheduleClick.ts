import { readAudioEngine } from '../engineAccess/readAudioEngine';

export function scheduleClick(time: number, accent: boolean, volume = 1): void {
    readAudioEngine().scheduleClick(time, accent, volume);
}
