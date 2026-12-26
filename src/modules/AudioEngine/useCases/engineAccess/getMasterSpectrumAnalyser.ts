import { readAudioEngine } from './readAudioEngine';

export function getMasterSpectrumAnalyser(): AnalyserNode {
    return readAudioEngine().masterSpectrumAnalyser;
}
