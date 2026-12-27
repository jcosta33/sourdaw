import { readAudioEngine } from './readAudioEngine';

export function getTrackStrip(trackId: string) {
    return readAudioEngine().getTrackStrip(trackId);
}
