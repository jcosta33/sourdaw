import { readAudioEngine } from './readAudioEngine';

export function getAudioTime(): number {
    return readAudioEngine().context?.currentTime ?? 0;
}
