import { type RefObject, useRef, useState } from 'react';

import { preferencesStore } from '#/modules/Preferences/stores';
import { type EditingTool } from '#/modules/WorkspaceShell/stores';

import { clipDragPreviewRef, previewDirtyFlag } from '../../stores/clipDragPreviewRef';
import { clipSelectionStore } from '../../stores/clipSelectionStore';
import { timelineViewStore } from '../../stores/timelineViewStore';
import { trackStore } from '../../stores/trackStore';
import { buildTimelineRenderModel } from '../../useCases/buildTimelineRenderModel';
import { acceptGhostClip } from '../../useCases/clip/acceptGhostClip';
import { audioClipStartTrimState } from '../../useCases/clipEditing/audioClipStartTrimState';
import { limitClipEndToSource } from '../../useCases/clipEditing/limitClipEndToSource';
import { selectClip } from '../../useCases/clipSelection/selectClip';
import { selectClipWithFocus } from '../../useCases/clipSelection/selectClipWithFocus';
import { toggleClipInSelection } from '../../useCases/clipSelection/toggleClipInSelection';
import { beginClipDrag, type DragState } from '../../useCases/timelineInteractions/beginClipDrag';
import { getTrackAtY as getTrackAtYHelper } from '../../useCases/timelineInteractions/getTrackAtY';
import { type ClipHitResult } from '../../useCases/timelineInteractions/hitTestClip/hitTestClip';
import { hitTestClipEdge } from '../../useCases/timelineInteractions/hitTestClipEdge';
import { snapToGrid } from '../../useCases/timelineInteractions/snapToGrid';
import { snapToGridOrClips } from '../../useCases/timelineInteractions/snapToGridOrClips';
import { snapToZeroCrossing } from '../../useCases/timelineInteractions/snapToZeroCrossingBeat';
import { selectTrack } from '../../useCases/toggleTrackState/selectTrack';
import { commitTimelineClipDrag } from '../helpers/commitTimelineClipDrag';
import {
    captureTimelineClipDragPreview,
    previewTimelineClipMove,
    previewTimelineClipStretch,
    previewTimelineTrimStart,
    type TimelineClipDragContext,
} from '../helpers/timelineClipDragPreview';
import { getContentY } from '../helpers/timelineMouse';

type ClipPressInput = {
    x: number;
    y: number;
    beat: number;
    tool: EditingTool;
    clipHit: ClipHitResult | null;
    shiftKey: boolean;
    metaKey: boolean;
    altKey: boolean;
};

type ClipInteractionOwner = {
    dragState: DragState | null;
    dragStateRef: RefObject<DragState | null>;
    pendingCollapseClipIdRef: RefObject<string | null>;
    dragContextRef: RefObject<TimelineClipDragContext | null>;
    dropRejectedRef: RefObject<{ reason: string | null; clipIds: Set<string> }>;
    setDragState: (state: DragState | null) => void;
    canvasRef: RefObject<HTMLCanvasElement | null>;
};

function getScrollY(): number {
    return timelineViewStore.value?.scrollY ?? 0;
}

function applyClipPressSelection(owner: ClipInteractionOwner, input: ClipPressInput): boolean {
    const clipHit = input.clipHit;
    if (!clipHit) {
        return true;
    }
    // Ghost clip click: accept it immediately (R-E1.2)
    const clipForHit = trackStore.value?.tracks
        .flatMap((track) => track.clips)
        .find((clip) => clip.id === clipHit.clipId);
    if (clipForHit?.isGhost) {
        acceptGhostClip(clipHit.clipId);
        return false;
    }
    selectTrack(clipHit.trackId);
    if (input.shiftKey || input.metaKey) {
        toggleClipInSelection(clipHit.clipId);
        return true;
    }
    // Pointer-down on a member of a multi-selection must NOT collapse the
    // selection — the press may become a drag (or an Alt+drag duplicate) of the
    // whole group. Focus the clip now; if the pointer comes back up without a
    // drag, collapse to it on mouse-up instead.
    const selectedIds = clipSelectionStore.value?.selectedClipIds ?? [];
    if (selectedIds.length > 1 && selectedIds.includes(clipHit.clipId)) {
        selectClip(clipHit.clipId);
        owner.pendingCollapseClipIdRef.current = clipHit.clipId;
    } else {
        selectClipWithFocus(clipHit.clipId);
    }
    return true;
}

function resolveClipDragMode(
    input: ClipPressInput,
    x: number,
    y: number
): 'move' | 'duplicate' | 'stretch' | 'trim-start' {
    const edgeHit = hitTestClipEdge(x, y);
    let dragMode: 'move' | 'duplicate' | 'stretch' | 'trim-start' = input.tool === 'stretch' ? 'stretch' : 'move';
    if (edgeHit && edgeHit.edge !== 'body' && input.tool === 'select') {
        dragMode = edgeHit.edge === 'left' ? 'trim-start' : 'stretch';
    }
    // Alt+drag on a clip: duplicate instead of move (R-B1)
    if (input.altKey && input.clipHit && dragMode === 'move') {
        dragMode = 'duplicate';
    }
    return dragMode;
}

function beginClipPress(owner: ClipInteractionOwner, input: ClipPressInput): void {
    const { x, y, clipHit } = input;
    if (!applyClipPressSelection(owner, input)) {
        return;
    }
    const dragMode = resolveClipDragMode(input, x, y);
    // Only a plain body press is a click-selection candidate; a trim, stretch,
    // or duplicate gesture released in place keeps the selection.
    if (dragMode !== 'move') {
        owner.pendingCollapseClipIdRef.current = null;
    }

    const drag = beginClipDrag(x, y, dragMode);
    if (!drag) {
        return;
    }
    // Capture original positions for all selected clips so mousemove can write
    // preview positions without touching any store.
    const selectedIds = clipSelectionStore.value?.selectedClipIds ?? [];
    const allIds = selectedIds.length > 1 && selectedIds.includes(drag.clipId) ? selectedIds : [drag.clipId];
    const state = trackStore.value;
    if (state) {
        const captured = captureTimelineClipDragPreview({
            tracks: state.tracks,
            clipIds: allIds,
            audioClock: audioClipStartTrimState.captureClock(),
        });
        clipDragPreviewRef.current = captured.preview;
        owner.dragContextRef.current = captured.context;
        owner.dropRejectedRef.current = { reason: null, clipIds: new Set<string>() };
        previewDirtyFlag.value = true;
    }
    owner.dragStateRef.current = drag;
    owner.setDragState(drag);
}

function previewTrimStartMove(owner: ClipInteractionOwner, dragState: DragState, rawBeat: number): void {
    const newStart = Math.max(0, Math.min(dragState.endBeat - 0.25, snapToGrid(rawBeat)));
    const preview = clipDragPreviewRef.current;
    if (
        preview &&
        previewTimelineTrimStart({
            preview,
            context: owner.dragContextRef.current,
            drag: dragState,
            newStart,
        })
    ) {
        previewDirtyFlag.value = true;
    }
}

function previewStretchMove(owner: ClipInteractionOwner, dragState: DragState, rawBeat: number): void {
    let newEnd = Math.max(dragState.startBeat + 0.25, snapToGrid(rawBeat));
    const trimmedClip = trackStore.value?.tracks
        .flatMap((track) => track.clips)
        .find((clip) => clip.id === dragState.clipId);

    if (preferencesStore.value?.snapToZeroCrossing && trimmedClip?.type === 'audio') {
        newEnd = snapToZeroCrossing(trimmedClip, newEnd);
    }
    // The edge stops at the end of the clip's source, and the commit writes the end previewed.
    if (trimmedClip) {
        newEnd = limitClipEndToSource(trimmedClip, newEnd);
    }

    const preview = clipDragPreviewRef.current;
    if (preview && previewTimelineClipStretch({ preview, drag: dragState, newEnd })) {
        previewDirtyFlag.value = true;
    }
}

function previewClipDragOverTracks(
    owner: ClipInteractionOwner,
    dragState: DragState,
    rawBeat: number,
    y: number
): void {
    const contentY = getContentY(y, getScrollY());
    const model = buildTimelineRenderModel();
    const tracks = model.tracks;
    const trackHit = getTrackAtYHelper(tracks, Math.max(0, contentY));
    const targetTrack = trackHit ? tracks[trackHit.index] : null;
    const snapTrackId = targetTrack?.id ?? dragState.sourceTrackId;
    const snappedBeat = Math.max(0, snapToGridOrClips(rawBeat - dragState.offsetBeat, snapTrackId, dragState.clipId));

    if (!targetTrack) {
        // No track under the pointer (e.g. below the last row): any rejection
        // reason recorded over an earlier row no longer describes the drop the
        // user is about to make, so it must not survive to surface at mouse-up.
        owner.dropRejectedRef.current = { reason: null, clipIds: new Set<string>() };
        return;
    }

    // The row under the pointer; this block only runs when the pointer is over
    // a track row, so the index always resolves.
    const targetIndex = tracks.findIndex((track) => track.id === targetTrack.id);
    const selectedIds = clipSelectionStore.value?.selectedClipIds ?? [];
    const preview = clipDragPreviewRef.current;
    if (!preview) {
        return;
    }
    const rejection = previewTimelineClipMove({
        preview,
        context: owner.dragContextRef.current,
        tracks,
        selectedIds,
        drag: dragState,
        targetTrack,
        targetIndex,
        snappedBeat,
    });
    owner.dropRejectedRef.current = rejection;
    if (owner.canvasRef.current) {
        owner.canvasRef.current.style.cursor = rejection.clipIds.has(dragState.clipId) ? 'not-allowed' : 'grabbing';
    }
    previewDirtyFlag.value = true;
}

function previewClipMove(owner: ClipInteractionOwner, x: number, y: number): void {
    const dragState = owner.dragState;
    if (!dragState) {
        return;
    }
    if (owner.canvasRef.current) {
        owner.canvasRef.current.style.cursor = 'grabbing';
    }

    const view = timelineViewStore.value;
    if (!view) {
        return;
    }
    const rawBeat = x / view.pixelsPerBeat + view.scrollX / view.pixelsPerBeat;
    if (dragState.mode === 'trim-start') {
        previewTrimStartMove(owner, dragState, rawBeat);
        return;
    }
    if (dragState.mode === 'stretch') {
        previewStretchMove(owner, dragState, rawBeat);
        return;
    }
    previewClipDragOverTracks(owner, dragState, rawBeat, y);
}

function releaseClipInteraction(owner: ClipInteractionOwner): void {
    const dragState = owner.dragState;
    if (!dragState) {
        return;
    }
    // Commit preview positions to the store in one batch, then clear the ref.
    const preview = clipDragPreviewRef.current;
    clipDragPreviewRef.current = null;
    previewDirtyFlag.value = true;

    const pendingCollapseClipId = owner.pendingCollapseClipIdRef.current;
    owner.pendingCollapseClipIdRef.current = null;

    // Surface a rejected drop (locked clip, incompatible track kind) at drop
    // time; rejected clips were held at their origin in the preview and are
    // excluded from the commit below.
    const dropRejected = owner.dropRejectedRef.current;
    owner.dropRejectedRef.current = { reason: null, clipIds: new Set<string>() };
    owner.dragContextRef.current = null;

    commitTimelineClipDrag({
        drag: { clipId: dragState.clipId, mode: dragState.mode },
        preview,
        pendingCollapseClipId,
        dropRejected,
    });

    owner.dragStateRef.current = null;
    owner.setDragState(null);
    if (owner.canvasRef.current) {
        owner.canvasRef.current.style.cursor = '';
    }
}

function cancelClipInteraction(owner: ClipInteractionOwner): boolean {
    const active = owner.dragStateRef.current !== null;
    owner.dragStateRef.current = null;
    owner.pendingCollapseClipIdRef.current = null;
    owner.dragContextRef.current = null;
    owner.dropRejectedRef.current = { reason: null, clipIds: new Set<string>() };
    owner.setDragState(null);
    return active;
}

/**
 * Owns the clip pointer session: press-time selection/ghost handling, the drag
 * preview state and its release. Preview geometry and commit dispatch live in the
 * clip-drag helpers; the shared preview refs and cancellation live with the
 * gesture session.
 */
export function useTimelineClipInteraction(canvasRef: RefObject<HTMLCanvasElement | null>) {
    const [dragState, setDragState] = useState<DragState | null>(null);
    const dragStateRef = useRef<DragState | null>(null);
    // Clip id that should become the sole selection on pointer-up if the press
    // never turned into a drag (pointer-down on a multi-selection member keeps
    // the selection so the group can be dragged; a plain click collapses it).
    const pendingCollapseClipIdRef = useRef<string | null>(null);
    // Per-drag clip metadata captured at drag start: clip types (for track-kind
    // drop compatibility) and locked membership (locked clips never preview).
    const dragContextRef = useRef<TimelineClipDragContext | null>(null);
    // Drop rejection computed during the last preview pass: the reason surfaced
    // at drop time and the clips excluded from the commit.
    const dropRejectedRef = useRef<{ reason: string | null; clipIds: Set<string> }>({
        reason: null,
        clipIds: new Set<string>(),
    });
    const owner: ClipInteractionOwner = {
        dragState,
        dragStateRef,
        pendingCollapseClipIdRef,
        dragContextRef,
        dropRejectedRef,
        setDragState,
        canvasRef,
    };

    const hasActive = (): boolean => owner.dragStateRef.current !== null;
    const clearPendingCollapse = (): void => {
        // The ref only ever describes the press currently in flight. Clear it
        // unconditionally before anything can re-arm it — a press whose drag
        // never started otherwise leaves it armed for a later press to consume.
        owner.pendingCollapseClipIdRef.current = null;
    };

    return {
        dragState,
        clearPendingCollapse,
        beginPress: (input: ClipPressInput): void => beginClipPress(owner, input),
        previewMove: (x: number, y: number): void => previewClipMove(owner, x, y),
        release: (): void => releaseClipInteraction(owner),
        cancel: (): boolean => cancelClipInteraction(owner),
        hasActive,
    };
}
