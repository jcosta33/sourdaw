import { logger } from '#/infra/logger/appLogger';
import { clipSelectionStore, trackStore } from '#/modules/Arrangement/stores';
import {
    clearClipSelection,
    deleteClips,
    deleteTimeRange,
    executeUndoableInsertTime,
    selectAllClips,
    setMarqueeSelection,
} from '#/modules/Arrangement/useCases';
import { executeUserAppAction, pushUndoEntry, redo, undo } from '#/modules/Command/useCases';

import { getAllClipIds } from '../../../selectionHelpers/getAllClipIds';
import { selectedClipDuplicateShortcut } from '../../clipShortcuts/selectedClipDuplicateShortcut';

// ── Undo / redo ──────────────────────────────────────
function handleUndo(): boolean {
    void undo();
    return true;
}

function handleRedo(): boolean {
    void redo();
    return true;
}

// ── Delete (marquee-aware) ───────────────────────────
/**
 * Delete callback used by `editing.deleteSelection` (Delete / Backspace).
 * Splits into two distinct paths:
 *   • If a marquee selection is active, delete the time range on those
 *     tracks (not undoable today — tracked separately in the audit).
 *   • Otherwise, delete the currently selected clip(s) through
 *     Arrangement's `deleteClips`, the route the clip menu's Delete also
 *     takes: one batch of registered `removeClip` actions, whose inverses
 *     restore each clip with its MIDI notes and satellite state (automation
 *     lanes, gain envelope, warp markers) and whose semantics are
 *     ripple-aware, so one keypress deletes as one undo step (#3622).
 * Returns `true` when the caller should `preventDefault()`. Returns
 * `false` when there is nothing to delete, so the browser default
 * (caret backspace in inputs etc.) is preserved — handleKeydown
 * already excludes input targets before reaching this branch.
 */
function handleDeleteSelection(): boolean {
    const ws = clipSelectionStore.value;
    if (!ws) {
        return false;
    }

    if (ws.marqueeSelection) {
        const { startBeat, endBeat, trackIds } = ws.marqueeSelection;
        deleteTimeRange(startBeat, endBeat, trackIds);
        setMarqueeSelection(null);
        return true;
    }

    const ids = (() => {
        if (ws.selectedClipIds.length > 0) {
            return ws.selectedClipIds;
        }
        if (ws.selectedClipId) {
            return [ws.selectedClipId];
        }
        return [];
    })();
    if (ids.length === 0) {
        return false;
    }

    const allClips = trackStore.value?.tracks.flatMap((time) => time.clips) ?? [];
    const deletedClips = ids
        .map((id) => allClips.find((clip) => clip.id === id))
        .filter((clip): clip is NonNullable<typeof clip> => clip !== undefined);

    if (deletedClips.length === 0) {
        return false;
    }

    void deleteClips(deletedClips.map((clip) => clip.id)).catch((error: unknown) => {
        logger.error(new Error('Keyboard shortcut clip delete failed', { cause: error }));
    });
    clearClipSelection();
    return true;
}

function handleDeleteTimeRange(): boolean {
    // R-B4: delete contents of time selection (marqueeSelection)
    const sel = clipSelectionStore.value?.marqueeSelection;
    if (!sel) {
        return false;
    }
    // deleteTimeRange already pushes its own undo entry
    deleteTimeRange(sel.startBeat, sel.endBeat, sel.trackIds);
    return true;
}

function handleInsertSilence(): boolean {
    // R-B4: insert silence (gap) at the time selection range
    const sel = clipSelectionStore.value?.marqueeSelection;
    if (!sel) {
        return false;
    }
    const transaction = executeUndoableInsertTime(sel.startBeat, sel.endBeat - sel.startBeat);
    if (!transaction) {
        return true;
    }
    pushUndoEntry('Insert Silence', transaction.undo, transaction.redo, {
        restoresBufferIds: transaction.restoresBufferIds,
    });
    return true;
}

function handleDuplicateTimeRange(): boolean {
    // R-B4: duplicate the time selection range forward
    const sel = clipSelectionStore.value?.marqueeSelection;
    if (!sel) {
        return false;
    }
    selectedClipDuplicateShortcut.duplicateTimeRange(sel.startBeat, sel.endBeat);
    return true;
}

function handleDuplicateTrack(): boolean {
    const selectedId = trackStore.value?.selectedTrackId;
    if (selectedId) {
        void executeUserAppAction({ type: 'duplicateTrack', payload: { trackId: selectedId } });
    }
    return true;
}

function handleSelectAllClips(): boolean {
    selectAllClips(getAllClipIds);
    return true;
}

export const editingCallbackShortcuts = {
    undo: handleUndo,
    redo: handleRedo,
    deleteSelection: handleDeleteSelection,
    deleteTimeRange: handleDeleteTimeRange,
    insertSilence: handleInsertSilence,
    duplicateTimeRange: handleDuplicateTimeRange,
    duplicateTrack: handleDuplicateTrack,
    selectAllClips: handleSelectAllClips,
};
