import { readAudioEngine } from '../engineAccess/readAudioEngine';

export function stopAllScheduled(): void {
    readAudioEngine().stopAllScheduled();
}
