import { readAudioEngine } from './readAudioEngine';

export function getMasterAnalyser(): AnalyserNode {
    return readAudioEngine().masterAnalyser;
}
