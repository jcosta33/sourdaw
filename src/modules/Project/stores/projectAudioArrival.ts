let openProjectAudioArrivesFromSession = false;

/**
 * Whether the open project was loaded from a collaboration session and its
 * audio is expected to arrive through that session. The fact lasts as long as
 * the project stays open: an ordinary load is what lets audio be called
 * missing again.
 */
export function readOpenProjectAudioArrivesFromSession(): boolean {
    return openProjectAudioArrivesFromSession;
}

export function setOpenProjectAudioArrivesFromSession(arrivesFromSession: boolean): void {
    openProjectAudioArrivesFromSession = arrivesFromSession;
}
