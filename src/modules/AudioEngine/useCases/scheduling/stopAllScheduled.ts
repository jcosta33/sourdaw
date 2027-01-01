import { readAudioEngine } from '../engineAccess/readAudioEngine';

export function stopAllScheduled(editCutoff?: number): void {
    if (editCutoff === undefined) {
        readAudioEngine().stopAllScheduled();
        return;
    }
    readAudioEngine().stopAllScheduled(editCutoff);
}
