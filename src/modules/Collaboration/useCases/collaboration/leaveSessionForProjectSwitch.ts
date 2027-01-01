import { leaveSession } from './leaveSession';

/** Leave because another project is opening, which makes its own announcement. */
export function leaveSessionForProjectSwitch(): Promise<void> {
    return leaveSession({ announceKeptProject: false, clearRecoveries: true });
}
