import { automationStore } from '../stores/automationStore';

import { findFollowerLaneRefusal } from './automation/findFollowerLaneRefusal';
import { abortActiveDrawSession, automationDrawModeState } from './automationDrawMode';

/** Flush the accumulated draw-state to the CRDT store. */
export function flushPendingDrawState(): void {
    const activeSession = automationDrawModeState.activeSession;
    if (activeSession === null || activeSession.pendingState === null) {
        return;
    }

    if (findFollowerLaneRefusal(activeSession.laneId) !== null) {
        abortActiveDrawSession();
        return;
    }

    automationStore.set(activeSession.pendingState);
    activeSession.pendingState = null;
    activeSession.rafId = null;
}
