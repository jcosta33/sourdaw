import { clipSelectionStore, trackStore } from '#/modules/Arrangement/stores';
import { selectClipWithFocus } from '#/modules/Arrangement/useCases';

export function getSelectedGhostClipId(): string | null {
    const selectedId = clipSelectionStore.value?.selectedClipId;
    if (!selectedId) {
        return null;
    }
    const state = trackStore.value;
    const isGhost =
        (state?.ghostClips ?? []).some((g) => g.id === selectedId) ||
        state?.tracks.flatMap((time) => time.clips).some((context) => context.id === selectedId && context.isGhost);
    return isGhost ? selectedId : null;
}

function getAllGhostClipIds(): string[] {
    const state = trackStore.value;
    const tracks = state?.tracks ?? [];
    const ghostClips = state?.ghostClips ?? [];
    const ghostsFromTracks = tracks.flatMap((time) => time.clips).filter((context) => context.isGhost);
    return [...ghostsFromTracks, ...ghostClips].map((context) => context.id);
}

function cycleGhostClip(direction: 1 | -1): boolean {
    // R-E1.2: Alt+]/[ cycle through ghost clips
    const allGhosts = getAllGhostClipIds();

    if (allGhosts.length === 0) {
        return false;
    }
    const currentId = clipSelectionStore.value?.selectedClipId;
    const currentIdx = currentId ? allGhosts.indexOf(currentId) : -1;
    const nextIdx = (currentIdx + direction + allGhosts.length) % allGhosts.length;
    const nextId = allGhosts[nextIdx];
    if (nextId) {
        selectClipWithFocus(nextId);
    }
    return true;
}

export const ghostClipCallbackShortcuts = {
    cycleGhostClipNext: () => cycleGhostClip(1),
    cycleGhostClipPrev: () => cycleGhostClip(-1),
};
