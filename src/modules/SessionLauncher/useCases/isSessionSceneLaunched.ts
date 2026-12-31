type SceneTrack = { readonly id: string; readonly clips: readonly unknown[] };

/** Whether every clip of a scene is launched and no other clip is. */
export function isSessionSceneLaunched(
    tracks: readonly SceneTrack[],
    activeSlots: Readonly<Record<string, number>>,
    sceneIndex: number
): boolean {
    let launched = 0;
    for (const track of tracks) {
        const slot = activeSlots[track.id];
        const playsAnotherClip = slot !== undefined && slot !== sceneIndex && track.clips[slot] !== undefined;
        const hasClip = track.clips[sceneIndex] !== undefined;
        if (playsAnotherClip || (hasClip && slot !== sceneIndex)) {
            return false;
        }
        if (hasClip) {
            launched += 1;
        }
    }
    return launched > 0;
}
