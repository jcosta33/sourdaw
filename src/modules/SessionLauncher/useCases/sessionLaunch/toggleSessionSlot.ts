import { sessionLaunchStore, type SessionLaunchState } from '../../stores/sessionLaunchStore';

const emptyState: SessionLaunchState = { activeSlots: {} };

/**
 * Toggle the launched clip slot for a track: launching `clipId` when it is
 * not already active, or clearing it when it is. Write boundary for the
 * session-launch store so the SessionView no longer mutates the store inline.
 */
export function toggleSessionSlot(trackId: string, clipId: string): void {
    const current = sessionLaunchStore.value ?? emptyState;
    if (current.activeSlots[trackId] === clipId) {
        const next = Object.fromEntries(Object.entries(current.activeSlots).filter(([id]) => id !== trackId));
        sessionLaunchStore.set({ activeSlots: next });
        return;
    }
    sessionLaunchStore.set({ activeSlots: { ...current.activeSlots, [trackId]: clipId } });
}
