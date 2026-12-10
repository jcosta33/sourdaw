import { readAudioEngine } from '../engineAccess/readAudioEngine';

export function getCurrentTime(): number {
    return readAudioEngine().context.currentTime;
}
