import { readAudioEngine } from './readAudioEngine';

export function ensureTrackStrip(trackId: string) {
    return readAudioEngine().ensureTrackStrip(trackId);
}
