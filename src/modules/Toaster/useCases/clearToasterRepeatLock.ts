import { activeNoteRepeatSessions } from './noteRepeatState';

export function clearToasterRepeatLock(deviceId: string): void {
    const session = activeNoteRepeatSessions.get(deviceId);
    if (session) {
        delete session.lock;
    }
}
