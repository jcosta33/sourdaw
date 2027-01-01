import { pushUndoEntry } from '#/modules/Command/useCases';

import { automationStore } from '../stores/automationStore';

import { findFollowerLaneRefusal } from './automation/findFollowerLaneRefusal';
import { abortActiveDrawSession, automationDrawModeState } from './automationDrawMode';
import { flushPendingGainRecordingHistory } from './automationRecording/flushPendingGainRecordingHistory';
import { flushPendingDrawState } from './flushPendingDrawState';

/**
 * End the draw session and register an undo entry.
 */
export function endDrawSession(): void {
    const activeSession = automationDrawModeState.activeSession;
    if (activeSession === null) {
        return;
    }

    if (findFollowerLaneRefusal(activeSession.laneId) !== null) {
        abortActiveDrawSession();
        return;
    }

    if (activeSession.rafId !== null) {
        cancelAnimationFrame(activeSession.rafId);
        activeSession.rafId = null;
    }
    flushPendingDrawState();

    const { laneId, previousPoints, completeOrdinaryPrefix } = activeSession;
    const state = automationStore.value;
    const currentLane = state?.lanes.find((lane) => lane.id === laneId);
    const currentPoints = currentLane ? [...currentLane.points] : [];

    flushPendingGainRecordingHistory(laneId, completeOrdinaryPrefix);
    pushUndoEntry(
        'Draw automation',
        () => {
            if (findFollowerLaneRefusal(laneId) !== null) {
                return;
            }
            const undoState = automationStore.value;
            if (!undoState) {
                return;
            }

            automationStore.set({
                lanes: undoState.lanes.map((lane) => (lane.id === laneId ? { ...lane, points: previousPoints } : lane)),
            });
        },
        () => {
            if (findFollowerLaneRefusal(laneId) !== null) {
                return;
            }
            const redoState = automationStore.value;
            if (!redoState) {
                return;
            }

            automationStore.set({
                lanes: redoState.lanes.map((lane) => (lane.id === laneId ? { ...lane, points: currentPoints } : lane)),
            });
        }
    );

    automationDrawModeState.activeSession = null;
}
