import { readAudioEngine } from './readAudioEngine';

export function getTrackAnalyser(trackId: string): AnalyserNode | null {
    return readAudioEngine().getTrackStrip(trackId)?.analyserNode ?? null;
}
