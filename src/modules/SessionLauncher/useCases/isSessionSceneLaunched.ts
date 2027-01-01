type SceneTrack = { readonly id: string; readonly clips: readonly { readonly id: string }[] };

/** Whether every clip of a scene is launched and no other clip is. */
export function isSessionSceneLaunched(
    tracks: readonly SceneTrack[],
    activeSlots: Readonly<Record<string, string>>,
    sceneIndex: number
): boolean {
    let launched = 0;
    for (const track of tracks) {
        const activeClipId = activeSlots[track.id];
        const sceneClip = track.clips[sceneIndex];
        const playsAnotherClip =
            activeClipId !== undefined &&
            activeClipId !== sceneClip?.id &&
            track.clips.some((clip) => clip.id === activeClipId);
        if (playsAnotherClip || (sceneClip !== undefined && activeClipId !== sceneClip.id)) {
            return false;
        }
        if (sceneClip !== undefined) {
            launched += 1;
        }
    }
    return launched > 0;
}
