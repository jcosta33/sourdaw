import { nativeClapDetectorStatusStore } from '../../stores/nativeClapDetectorStatusStore';

let startRequest = 0;

export function invalidateSavedClapDetectorStart(): () => boolean {
    startRequest += 1;
    nativeClapDetectorStatusStore.set(null);
    const request = startRequest;
    return () => startRequest === request;
}
