import { readAudioEngine } from '../engineAccess/readAudioEngine';

export function updateMidiFxParam(trackId: string, fxId: string, paramId: string, value: number): void {
    readAudioEngine().updateMidiFxParam(trackId, fxId, paramId, value);
}
