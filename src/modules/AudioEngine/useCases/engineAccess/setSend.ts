import { readAudioEngine } from './readAudioEngine';
import { refreshRouteDelays } from './refreshRouteDelays';

export function setSend(sourceTrackId: string, busId: string, level: number, preFader: boolean): void {
    const engine = readAudioEngine();
    engine.setSend(sourceTrackId, busId, level, preFader);
    refreshRouteDelays(engine);
}
