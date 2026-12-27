import { readAudioEngine } from './readAudioEngine';

export function resumeEngine(): Promise<void> {
    return readAudioEngine().resume();
}
