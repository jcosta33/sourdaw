import { readAudioEngine } from '../engineAccess/readAudioEngine';

export function scheduleTrackVcaMultiplier(trackId: string, multiplier: number, time: number): void {
    readAudioEngine().scheduleTrackVcaMultiplier(trackId, multiplier, time);
}
