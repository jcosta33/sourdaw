import { getNativeMasterDisplayAnalysers } from './nativeMasterDisplayFeed';
import { readAudioEngine } from './readAudioEngine';

export function getMasterAnalyser(): AnalyserNode {
    const composite = getNativeMasterDisplayAnalysers();
    if (composite) {
        return composite.mono;
    }
    return readAudioEngine().masterAnalyser;
}
