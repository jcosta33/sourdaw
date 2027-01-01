import { sessionLaunchStore, type SessionLaunchState } from '../../stores/sessionLaunchStore';

type SceneLaunchTrack = { readonly id: string; readonly clips: readonly { readonly id: string }[] };

const emptyState: SessionLaunchState = { activeSlots: {} };

/**
 * Launch a scene across the given tracks: updates each track in `tracks` to
 * its clip id at `sceneIndex` (clearing tracks with no clip there) while
 * leaving tracks outside `tracks` untouched so hidden playing tracks keep
 * their state. Write boundary for the session-launch store.
 */
export function launchSessionScene(tracks: readonly SceneLaunchTrack[], sceneIndex: number): void {
    const current = sessionLaunchStore.value ?? emptyState;
    const targetIds = new Set(tracks.map((track) => track.id));
    const next: Record<string, string> = {};
    for (const [trackId, clipId] of Object.entries(current.activeSlots)) {
        if (!targetIds.has(trackId)) {
            next[trackId] = clipId;
        }
    }
    for (const track of tracks) {
        const clip = track.clips[sceneIndex];
        if (clip !== undefined) {
            next[track.id] = clip.id;
        }
    }
    sessionLaunchStore.set({ activeSlots: next });
}
