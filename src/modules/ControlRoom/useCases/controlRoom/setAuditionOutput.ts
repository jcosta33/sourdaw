import { auditionOutputStore } from '../../stores/auditionOutput';

export function setAuditionOutput(destination: 'main' | 'cue'): void {
    auditionOutputStore.set(destination);
}
