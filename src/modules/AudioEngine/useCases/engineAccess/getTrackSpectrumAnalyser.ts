import { readAudioEngine } from './readAudioEngine';

export function getTrackSpectrumAnalyser(trackId: string): AnalyserNode | null {
    return readAudioEngine().getTrackSpectrumAnalyser(trackId);
}
