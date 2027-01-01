import { type DragEvent, type MouseEvent } from 'react';

import { seekWouldInterruptCapture } from '#/modules/Transport/useCases';
import { workspaceStore } from '#/modules/WorkspaceShell/stores';

import { hitTestClip } from '../../useCases/timelineInteractions/hitTestClip/hitTestClip';
import { setPlayheadFromClick } from '../../useCases/timelineInteractions/setPlayheadFromClick';
import { activateTimelineClipAt } from '../helpers/timelineClipActivation';
import { canvasXToBeat } from '../helpers/timelineMouse';

import { useTimelineCanvasGeometry } from './useTimelineCanvasGeometry';
import { useTimelineClipInteraction } from './useTimelineClipInteraction';
import { useTimelineContextMenu } from './useTimelineContextMenu';
import { useTimelineEditToolGestures } from './useTimelineEditToolGestures';
import { useTimelineFileDrop } from './useTimelineFileDrop';
import { useTimelineGestures } from './useTimelineGestures';
import { useTimelineGestureSession } from './useTimelineGestureSession';
import { useTimelineInlineContentGestures } from './useTimelineInlineContentGestures';
import { useTimelinePinchZoom } from './useTimelinePinchZoom';
import { useTimelinePointerPresence } from './useTimelinePointerPresence';
import { useTimelineRubberBandGesture } from './useTimelineRubberBandGesture';

export type { ContextMenuState } from './useTimelineContextMenu';

/**
 * Composes the timeline pointer owners and wires the canvas DOM events to them:
 * tool routing on press, the active gesture on move, and the matching commit on
 * release. Gesture state, preview math, selection, cancellation, presence and
 * menu state live with their owners.
 */
export const useTimelineInteractions = (canvasRef: React.RefObject<HTMLCanvasElement | null>, surfaceVersion = 0) => {
    useTimelineGestures(canvasRef, surfaceVersion);

    const { getCanvasRect, getCanvasCoords, getReleasePoint } = useTimelineCanvasGeometry(canvasRef, surfaceVersion);
    const { handlePointerDown, handlePointerMove, handlePointerUp } = useTimelinePinchZoom(surfaceVersion);
    const clipInteraction = useTimelineClipInteraction(canvasRef);
    const rubberBandGesture = useTimelineRubberBandGesture();
    const inlineContent = useTimelineInlineContentGestures();
    const editTools = useTimelineEditToolGestures();
    const session = useTimelineGestureSession({
        canvasRef,
        surfaceVersion,
        gestures: [clipInteraction, rubberBandGesture, inlineContent, editTools],
    });
    const presence = useTimelinePointerPresence();
    const getBeatFromX = (x: number): number => canvasXToBeat(x);
    const { contextMenu, setContextMenu, handleContextMenu } = useTimelineContextMenu({
        getCanvasCoords,
        getBeatFromX,
        hasActiveGesture: session.hasActiveGesture,
    });
    const { handleFileDrop, isDragOver, setIsDragOver, isImporting } = useTimelineFileDrop({
        getCanvasCoords: (event: DragEvent<HTMLDivElement>): { x: number; y: number } => {
            const rect = getCanvasRect();
            if (!rect) {
                return { x: 0, y: 0 };
            }
            return { x: event.clientX - rect.left, y: event.clientY - rect.top };
        },
        getBeatFromX,
    });

    const getActiveTool = () => workspaceStore.value?.activeTool ?? 'select';

    // ── Mouse Down ────────────────────────────────────────────────────────────

    const handleMouseDown = (event: MouseEvent<HTMLCanvasElement>) => {
        if (event.button !== 0) {
            return;
        }
        clipInteraction.clearPendingCollapse();
        const { x, y } = getCanvasCoords(event);
        const beat = getBeatFromX(x);
        const tool = getActiveTool();

        if (tool === 'marquee') {
            rubberBandGesture.begin(tool, x, y);
            if (!seekWouldInterruptCapture()) {
                setPlayheadFromClick(x);
            }
            return;
        }

        if (editTools.begin(tool, x, y, beat)) {
            return;
        }

        if (tool !== 'select' && tool !== 'stretch') {
            return;
        }

        // ── Ctrl/Cmd+Shift+drag: slip edit clip content (A10) ──
        if ((event.ctrlKey || event.metaKey) && event.shiftKey) {
            const slipHit = hitTestClip(x, y);
            if (slipHit && inlineContent.beginSlip(x, slipHit)) {
                return;
            }
        }

        // ── Select tool: clip hit → select + maybe begin drag ──
        const clipHit = hitTestClip(x, y);
        if (clipHit?.noteId && inlineContent.beginNoteDrag(clipHit, beat, y)) {
            return;
        }
        clipInteraction.beginPress({
            x,
            y,
            beat,
            tool,
            clipHit,
            shiftKey: event.shiftKey,
            metaKey: event.metaKey,
            altKey: event.altKey,
        });

        if (!clipHit) {
            rubberBandGesture.begin(tool, x, y);
            setPlayheadFromClick(x);
        }
    };

    // ── Mouse Move ────────────────────────────────────────────────────────────

    const handleMouseMove = (event: MouseEvent<HTMLCanvasElement>) => {
        const { x, y } = getCanvasCoords(event);

        if (inlineContent.hasActiveNote()) {
            inlineContent.previewNote(x, y);
            return;
        }

        presence.update(
            x,
            y,
            clipInteraction.dragState !== null ||
                editTools.hasActiveAuto() ||
                editTools.hasActiveDraw() ||
                rubberBandGesture.hasActive()
        );

        if (editTools.hasActiveAuto()) {
            editTools.previewAuto(x, y);
            return;
        }

        if (editTools.hasActiveDraw()) {
            return;
        }

        if (inlineContent.hasActiveSlip()) {
            inlineContent.previewSlip(x);
            return;
        }

        if (rubberBandGesture.hasActive()) {
            rubberBandGesture.preview(x, y);
            return;
        }

        clipInteraction.previewMove(x, y);
    };

    // ── Mouse Up ──────────────────────────────────────────────────────────────

    const handleMouseUp = (event: MouseEvent<HTMLCanvasElement>) => {
        if (event.button !== 0) {
            return;
        }
        if (inlineContent.hasActiveNote()) {
            inlineContent.commitNote();
            return;
        }
        if (inlineContent.hasActiveSlip()) {
            const { x } = getCanvasCoords(event);
            inlineContent.commitSlip(x);
            return;
        }
        if (editTools.hasActiveAuto()) {
            editTools.commitAuto();
            return;
        }
        if (editTools.hasActiveDraw()) {
            const { x } = getCanvasCoords(event);
            editTools.commitDraw(x);
            return;
        }
        if (rubberBandGesture.hasActive()) {
            if (rubberBandGesture.release(() => getReleasePoint(event)) === 'committed') {
                return;
            }
        }
        clipInteraction.release();
    };

    // Pointer leaving the canvas mid-gesture cancels the clip, note, slip, and
    // automation drags rather than committing at the last position (audit:
    // arrangement focus-loss cancellation). A rubber-band lasso is the exception:
    // the canvas fills its container edge-to-edge, so dragging the lasso past
    // that edge is the ordinary way to select everything from a point onward —
    // leaving still commits it, exactly like releasing the mouse button would.
    const handleMouseLeave = (event: MouseEvent<HTMLCanvasElement>): void => {
        if (rubberBandGesture.hasActive()) {
            rubberBandGesture.leave(() => getReleasePoint(event));
            return;
        }
        session.cancelActiveGesture();
    };

    // ── Double Click ──────────────────────────────────────────────────────────

    const handleDoubleClick = (event: MouseEvent<HTMLCanvasElement>) => {
        const { x, y } = getCanvasCoords(event);
        activateTimelineClipAt(x, y);
    };

    return {
        handleMouseDown,
        handleMouseMove,
        handleMouseUp,
        handleMouseLeave,
        handleDoubleClick,
        handleContextMenu,
        handlePointerDown,
        handlePointerMove,
        handlePointerUp,
        handlePointerCancel: handlePointerUp,
        handleFileDrop,
        getCursor: presence.getCursor,
        setIsDragOver,
        isDragOver,
        isImporting,
        rubberBand: rubberBandGesture.rubberBand,
        contextMenu,
        setContextMenu,
    };
};
