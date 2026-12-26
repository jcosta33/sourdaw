import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';

export function invalidateFlatClock(owner: object): void {
    const session = nativeLiveGraphSession;
    const source = session.clipProgrammeSource;
    if (session.backend === owner && source && source.flatTempoBpm !== null) {
        session.clipProgrammeSource = { ...source, flatTempoBpm: null };
    }
}
