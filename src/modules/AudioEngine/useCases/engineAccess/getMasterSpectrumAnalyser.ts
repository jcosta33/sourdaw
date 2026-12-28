import { getNativeMasterDisplayAnalysers } from './nativeMasterDisplayFeed';
import { readAudioEngine } from './readAudioEngine';

export function getMasterSpectrumAnalyser(): AnalyserNode {
    const composite = getNativeMasterDisplayAnalysers();
    if (composite) {
        return composite.spectrum;
    }
    return readAudioEngine().masterSpectrumAnalyser;
}
