import { getNativeMasterDisplayAnalysers } from './nativeMasterDisplayFeed';
import { readAudioEngine } from './readAudioEngine';

export type MasterStereoAnalysers = {
    left: AnalyserNode;
    right: AnalyserNode;
};

/**
 * The engine's genuine left/right analysis tap (see {@link AudioEngine}),
 * combined with native master PCM on a dedicated inaudible bus while native
 * carries programme (#9690). Unlike {@link getMasterAnalyser}, whose time-domain
 * data is always down-mixed to mono per the Web Audio spec, these two nodes read
 * one real channel each — the only source that can answer a stereo question such
 * as "are these channels in phase".
 */
export function getMasterStereoAnalysers(): MasterStereoAnalysers {
    const composite = getNativeMasterDisplayAnalysers();
    if (composite) {
        return { left: composite.left, right: composite.right };
    }
    const engine = readAudioEngine();
    return { left: engine.masterAnalyserLeft, right: engine.masterAnalyserRight };
}
