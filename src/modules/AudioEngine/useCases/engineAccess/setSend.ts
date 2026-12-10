import { readAudioEngine } from './readAudioEngine';

export function setSend(sourceTrackId: string, busId: string, level: number, preFader: boolean): void {
    readAudioEngine().setSend(sourceTrackId, busId, level, preFader);
}
