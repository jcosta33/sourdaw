import { readAudioEngine } from '../engineAccess/readAudioEngine';

export function setTrackVcaMultiplier(trackId: string, multiplier: number): void {
    readAudioEngine().setTrackVcaMultiplier(trackId, multiplier);
}
