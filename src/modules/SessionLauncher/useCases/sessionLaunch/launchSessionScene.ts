import { sessionLaunchStore } from '../../stores/sessionLaunchStore';

type SceneLaunchTrack = { readonly id: string; readonly clips: readonly { readonly id: string }[] };

/**
 * Launch a scene across the given tracks: each track with a clip at `sceneIndex`
 * sets its active slot to that clip's id, and tracks without one are omitted.
 * Write boundary for the session-launch store.
 */
export function launchSessionScene(tracks: readonly SceneLaunchTrack[], sceneIndex: number): void {
    const next: Record<string, string> = {};
    for (const track of tracks) {
        const clip = track.clips[sceneIndex];
        if (clip !== undefined) {
            next[track.id] = clip.id;
        }
    }
    sessionLaunchStore.set({ activeSlots: next });
}
