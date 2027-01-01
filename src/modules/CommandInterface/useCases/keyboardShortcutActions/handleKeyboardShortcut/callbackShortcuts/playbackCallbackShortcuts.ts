import { logger } from '#/infra/logger/appLogger';
import { clipSelectionStore, trackStore } from '#/modules/Arrangement/stores';
import {
    cancelActiveTimelineGesture,
    clearClipSelection,
    dismissGhostClip,
    setMarqueeSelection,
} from '#/modules/Arrangement/useCases';
import { loopStationStore } from '#/modules/SessionLauncher/stores';
import { stopAllSlots } from '#/modules/SessionLauncher/useCases';
import { panicAllNotes, setLoopRegion, stopPlayback } from '#/modules/Transport/useCases';
import { workspaceStore } from '#/modules/WorkspaceShell/stores';
import { closeCollaborationPanel } from '#/modules/WorkspaceShell/useCases';
import { isDragGestureActive } from '#/utils/UI/activeDragGesture';

import { getSelectedGhostClipId } from './ghostClipCallbackShortcuts';

function dismissesActiveSurface(key: string): boolean {
    // Escape cancels an in-progress timeline gesture first:
    // the gesture discards its preview (no history entry) and
    // the key does not fall through to transport stop.
    if (cancelActiveTimelineGesture()) {
        return true;
    }
    // A marked drag owns Escape completely: its own window listener
    // cancels it, so no later step may also act on the same key.
    // Returning true only prevents the default; that listener still runs.
    if (key === 'Escape' && isDragGestureActive()) {
        return true;
    }
    // The Collaborate panel is a non-modal floating surface, so Escape
    // dismisses it here, below a gesture cancel and above the selection
    // and transport steps, wherever focus is. Enter shares this binding
    // but is not a dismissal.
    if (key === 'Escape' && workspaceStore.value?.collaborationPanelOpen) {
        closeCollaborationPanel();
        return true;
    }
    return false;
}

function clearSelectionForStop(): boolean | null {
    // R-E1.2: Escape dismisses selected ghost clip first
    const ghostId = getSelectedGhostClipId();
    if (ghostId) {
        dismissGhostClip(ghostId);
        return true;
    }
    const ws = clipSelectionStore.value;
    // Then a marquee (time-range) selection: clearClipSelection
    // deliberately leaves it untouched, so Escape clears it here
    // before falling through to the clip selection.
    if (ws?.marqueeSelection) {
        setMarqueeSelection(null);
        return false;
    }
    if (ws && (ws.selectedClipIds.length > 0 || ws.selectedClipId)) {
        clearClipSelection();
        return false;
    }
    return null;
}

function hasActiveLoopStationSlot(): boolean {
    const loopState = loopStationStore.value;
    return (loopState?.slots ?? []).some((slot) => slot.state !== 'empty' && slot.state !== 'stopped');
}

function handleStopPlayback(key: string): boolean {
    if (dismissesActiveSurface(key)) {
        return true;
    }
    const selection = clearSelectionForStop();
    if (selection !== null) {
        return selection;
    }
    if (hasActiveLoopStationSlot()) {
        stopAllSlots();
        return true;
    }
    void stopPlayback().catch((error: unknown) => {
        logger.error(new Error('Keyboard shortcut stop request failed', { cause: error }));
    });
    return false;
}

function handlePanicAllNotes(): boolean {
    // Unconditional, unlike `stopPlayback` above: a panic must
    // not be swallowed by a selection or a ghost clip (MD-6).
    void panicAllNotes().catch((error: unknown) => {
        logger.error(new Error('Keyboard shortcut MIDI panic failed', { cause: error }));
    });
    return true;
}

function setLoopRegionForSelectedClips(selectedIds: string[]): void {
    const state = trackStore.value;
    if (!state) {
        return;
    }
    let lo = Infinity;
    let hi = -Infinity;
    for (const track of state.tracks) {
        for (const clip of track.clips) {
            if (!selectedIds.includes(clip.id)) {
                continue;
            }
            if (clip.startBeat < lo) {
                lo = clip.startBeat;
            }
            if (clip.endBeat > hi) {
                hi = clip.endBeat;
            }
        }
    }
    if (lo < hi) {
        setLoopRegion(lo, hi);
    }
}

function setLoopRegionForSingleClip(singleId: string): void {
    const state = trackStore.value;
    if (!state) {
        return;
    }
    for (const track of state.tracks) {
        const clip = track.clips.find((context) => context.id === singleId);
        if (clip) {
            setLoopRegion(clip.startBeat, clip.endBeat);
            break;
        }
    }
}

function handleLoopFromSelection(): boolean {
    // R-B4: time (marquee) selection takes priority over clip selection
    const marq = clipSelectionStore.value?.marqueeSelection;
    if (marq && marq.endBeat > marq.startBeat) {
        setLoopRegion(marq.startBeat, marq.endBeat);
        return true;
    }
    // R-B5: set transport loop region to the earliest start / latest end of selected clips
    const selectedIds = clipSelectionStore.value?.selectedClipIds ?? [];
    if (selectedIds.length > 0) {
        setLoopRegionForSelectedClips(selectedIds);
        return true;
    }
    // Fallback: single selected clip
    const singleId = clipSelectionStore.value?.selectedClipId;
    if (singleId) {
        setLoopRegionForSingleClip(singleId);
    }
    return true;
}

export const playbackCallbackShortcuts = {
    stopPlayback: handleStopPlayback,
    panicAllNotes: handlePanicAllNotes,
    loopFromSelection: handleLoopFromSelection,
};
