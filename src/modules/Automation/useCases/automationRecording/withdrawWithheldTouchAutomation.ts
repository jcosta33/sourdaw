import { discardTouchAutomation } from './discardTouchAutomation';
import { activeRecording } from './recordingSessionState';
import { withheldTouchTerminals } from './withheldTouchTerminalState';

export function withdrawWithheldTouchAutomation(key: string, authorizedOwner?: symbol): void {
    const session = activeRecording.get(key);
    for (const [owner, terminal] of withheldTouchTerminals) {
        if (terminal.key !== key || (owner === authorizedOwner && terminal.phase === 'withheld')) {
            continue;
        }
        // A transaction rollback must not revive a boundary-withdrawn claim.
        terminal.phase = 'withdrawn';
        if (session) {
            discardTouchAutomation(session.trackId, session.parameterId, owner, key);
        }
    }
}
