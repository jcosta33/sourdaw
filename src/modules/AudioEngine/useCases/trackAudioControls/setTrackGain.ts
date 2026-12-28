import { readAudioEngine } from '../engineAccess/readAudioEngine';

export function setTrackGain(trackId: string, gain: number): void {
    readAudioEngine().setTrackGain(trackId, gain);
}
