import { executeUserAppAction, generateGroupId } from '#/modules/Command/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type ClipDragPreview, type ClipPreviewPosition } from '../../stores/clipDragPreviewRef';
import { clipSelectionStore } from '../../stores/clipSelectionStore';
import { timelineEditingStore } from '../../stores/timelineEditingStore';
import { prepareDuplicateClipTargetId } from '../../useCases/clip/prepareDuplicateClipTargetId';
import { selectClipWithFocus } from '../../useCases/clipSelection/selectClipWithFocus';
import { type DragState } from '../../useCases/timelineInteractions/beginClipDrag';

export type TimelineClipDragRelease = {
    drag: Pick<DragState, 'clipId' | 'mode'>;
    preview: ClipDragPreview | null;
    pendingCollapseClipId: string | null;
    dropRejected: { reason: string | null; clipIds: ReadonlySet<string> };
};

export type TimelineClipDragReleaseOutcome = 'collapsed' | 'committed';

function previewHasMoved(preview: ClipDragPreview | null): boolean {
    if (!preview) {
        return false;
    }
    for (const [clipId, pos] of preview.positions.entries()) {
        const orig = preview.originals.get(clipId);
        if (!orig) {
            continue;
        }
        if (
            pos.trackId !== orig.trackId ||
            !Object.is(pos.startBeat, orig.startBeat) ||
            !Object.is(pos.endBeat, orig.endBeat)
        ) {
            return true;
        }
    }
    return false;
}

// A single-clip drag commits through the registered moveClip action (#3641):
// the handler performs the write and mints the undo entry, so admission
// refusals surface and session replay reaches the entry. Group gestures — the
// same mousedown test that seeded the preview — keep the callback commit even
// when locked or stale members leave exactly one previewed clip; multi-clip,
// ripple, draw, and duplicate-at-destination gestures dispatch their own
// registered actions (slice three). The write geometry is the callback loop's
// skip rule verbatim: a release in place commits nothing.
function commitSingleClipMove(input: {
    preview: ClipDragPreview;
    rippleEnabled: boolean;
    isGroupGesture: boolean;
}): boolean {
    if (input.isGroupGesture) {
        return false;
    }
    if (input.preview.positions.size !== 1) {
        return false;
    }
    const single = Array.from(input.preview.positions.entries())[0];
    if (!single) {
        return false;
    }
    const [clipId, pos] = single;
    const orig = input.preview.originals.get(clipId);
    if (!orig || (input.rippleEnabled && orig.trackId === pos.trackId)) {
        return false;
    }
    if (orig.trackId !== pos.trackId || !Object.is(orig.startBeat, pos.startBeat)) {
        void executeUserAppAction({
            type: 'moveClip',
            payload: { clipId, trackId: pos.trackId, startBeat: pos.startBeat },
        });
    }
    return true;
}

function commitDuplicateClipDrag(preview: ClipDragPreview, rejectedClipIds: ReadonlySet<string>): void {
    // Alt+drag duplicate: originals stay, copies land at drop positions (R-B1)
    // on the dragged-to track, as previewed. Per-clip dispatch through the
    // registered action (#3641); copy ids are still pre-allocated so undo removes
    // exactly the created clips, and one fresh group id per gesture makes the
    // whole gesture a single undo step.
    const candidates = Array.from(preview.positions).filter(([clipId]) => !rejectedClipIds.has(clipId));
    const { groupId, groupLabel } = generateGroupId(
        `Duplicate ${candidates.length} clip${candidates.length === 1 ? '' : 's'}`
    );
    for (const [clipId, pos] of candidates) {
        void executeUserAppAction(
            {
                type: 'duplicateClipAt',
                payload: {
                    clipId,
                    destinationTrackId: pos.trackId,
                    startBeat: pos.startBeat,
                    targetClipId: prepareDuplicateClipTargetId(),
                },
            },
            { groupId, groupLabel }
        );
    }
}

function commitMoveClipDrag(preview: ClipDragPreview, dragClipId: string): void {
    const rippleEnabled = timelineEditingStore.value?.rippleEditing ?? false;
    // Same mousedown group test that seeded the preview: a drag that began on a
    // multi-selection member is a group gesture even when locked or stale members
    // leave one previewed clip.
    const selectedClipIds = clipSelectionStore.value?.selectedClipIds ?? [];
    const isGroupGesture = selectedClipIds.length > 1 && selectedClipIds.includes(dragClipId);
    if (commitSingleClipMove({ preview, rippleEnabled, isGroupGesture })) {
        return;
    }
    // The whole group gesture commits through ONE registered moveClips dispatch
    // (#3641), not pushUndoEntry: the handler applies this loop's skip rules
    // verbatim, computes each ripple plan between sequential writes, and records
    // one history entry. History follows only clips whose write actually landed.
    const moves = Array.from(preview.positions).flatMap(([clipId, pos]) =>
        preview.originals.has(clipId) ? [{ clipId, trackId: pos.trackId, startBeat: pos.startBeat }] : []
    );
    if (moves.length > 0) {
        void executeUserAppAction({
            type: 'moveClips',
            payload: { moves, ripple: rippleEnabled },
        });
    }
}

function commitTrimStart(
    dragClipId: string,
    primaryPos: ClipPreviewPosition | undefined,
    primaryOrig: ClipPreviewPosition | undefined
): void {
    if (!primaryPos || !primaryOrig || primaryPos.startBeat === primaryOrig.startBeat) {
        return;
    }
    // Dispatched through the registered action (not pushUndoEntry) so admission
    // refusals surface and capability-gated step-over can reach the entry (#3641).
    // The handler's no-write result mints no entry; the geometry guard skips a
    // release in place.
    void executeUserAppAction({
        type: 'trimClipStart',
        payload: { clipId: dragClipId, newStartBeat: primaryPos.startBeat },
    });
}

function commitTrimEnd(
    dragClipId: string,
    primaryPos: ClipPreviewPosition | undefined,
    primaryOrig: ClipPreviewPosition | undefined
): void {
    if (!primaryPos || !primaryOrig || primaryPos.endBeat === primaryOrig.endBeat) {
        return;
    }
    // Same registered-action dispatch as trim start (#3641).
    void executeUserAppAction({
        type: 'trimClipEnd',
        payload: { clipId: dragClipId, newEndBeat: primaryPos.endBeat },
    });
}

function commitPreviewedDrag(input: {
    preview: ClipDragPreview;
    drag: Pick<DragState, 'clipId' | 'mode'>;
    primaryPos: ClipPreviewPosition | undefined;
    primaryOrig: ClipPreviewPosition | undefined;
    anyPreviewMoved: boolean;
    rejectedClipIds: ReadonlySet<string>;
}): void {
    if (input.drag.mode === 'duplicate' && input.anyPreviewMoved) {
        commitDuplicateClipDrag(input.preview, input.rejectedClipIds);
        return;
    }
    if (input.drag.mode === 'move') {
        commitMoveClipDrag(input.preview, input.drag.clipId);
        return;
    }
    if (input.drag.mode === 'trim-start' && input.primaryPos) {
        commitTrimStart(input.drag.clipId, input.primaryPos, input.primaryOrig);
    }
    if (input.drag.mode === 'stretch' && input.primaryPos) {
        commitTrimEnd(input.drag.clipId, input.primaryPos, input.primaryOrig);
    }
}

/**
 * Releases a clip drag: collapses a click that never moved on a multi-selection
 * member, reports a rejected drop, and dispatches the registered action each
 * drag mode commits to. It reads the current selection and ripple state and
 * performs no React state or preview-ref work; the gesture owner resets those.
 */
export function commitTimelineClipDrag(release: TimelineClipDragRelease): TimelineClipDragReleaseOutcome {
    const { drag, preview, pendingCollapseClipId, dropRejected } = release;
    const dragClipId = drag.clipId;
    const primaryPos = preview?.positions.get(dragClipId);
    const primaryOrig = preview?.originals.get(dragClipId);

    // A plain press on a multi-selection member that never became a drag
    // collapses the selection to that clip on release (the press itself
    // preserved the selection so the group could be dragged). "Never became a
    // drag" is judged across EVERY previewed clip, not just the primary: a
    // locked or drop-rejected primary never leaves its origin, but its followers
    // may have real previewed moves — collapsing then would silently discard
    // their commit and skip the rejection feedback.
    const anyPreviewMoved = previewHasMoved(preview);
    if (pendingCollapseClipId && !anyPreviewMoved && !dropRejected.reason) {
        selectClipWithFocus(pendingCollapseClipId);
        return 'collapsed';
    }
    if (dropRejected.reason) {
        notifyUser(dropRejected.reason, 'warning');
    }
    if (!preview || preview.positions.size === 0) {
        return 'committed';
    }

    commitPreviewedDrag({
        preview,
        drag,
        primaryPos,
        primaryOrig,
        anyPreviewMoved,
        rejectedClipIds: dropRejected.clipIds,
    });
    return 'committed';
}
