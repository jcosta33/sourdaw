import { readAudioEngine } from './readAudioEngine';

export function getAudioSampleRate(): number {
    return readAudioEngine().context?.sampleRate ?? 44100;
}
