import { playheadClockRef, setGestureClockSource } from '#/modules/Transport/stores';

export const fillTransportRegisteredPorts = (): void => {
    // No audio time elapses past the scheduler's committed anchor, so a capture answers the anchor beat.
    setGestureClockSource({
        getAudioTimeSeconds: () => playheadClockRef.audioTimeSeconds,
        readNativeCursorBeats: () => null,
    });
};
