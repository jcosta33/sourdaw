import { readAudioEngine } from '../engineAccess/readAudioEngine';

export function setTrackPan(trackId: string, pan: number): void {
    readAudioEngine().setTrackPan(trackId, pan);
}
