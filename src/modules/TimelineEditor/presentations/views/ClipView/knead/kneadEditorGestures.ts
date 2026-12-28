import { type Dispatch, type PointerEvent, type RefObject, type SetStateAction } from 'react';

import { type KneadClipState } from '#/modules/Knead/stores';
import { updateClipKneadState } from '#/modules/Knead/useCases';

import { getBlobHandleVisibility, type KneadDragState, type SourceWindow } from '../kneadWindowGeometry';

import { KNEAD_ROW_HEIGHT } from './kneadEditorModel';
import { findKneadBlobHit, getKneadCursorForHotspot, getKneadHotspot } from './kneadGestureModel';

type UseKneadEditorGesturesOptions = {
    canvasRef: RefObject<HTMLCanvasElement | null>;
    clipId: string;
    kneadState: KneadClipState | undefined;
    visibleSourceWindow: SourceWindow;
    pixelsPerSecond: number;
    dragStartRef: RefObject<KneadDragState | null>;
    isDragging: boolean;
    setIsDragging: Dispatch<SetStateAction<boolean>>;
    setHoveredBlobId: Dispatch<SetStateAction<string | null>>;
};

type ApplyKneadBlobDragInput = {
    clipId: string;
    drag: KneadDragState;
    x: number;
    y: number;
    pixelsPerSecond: number;
};

const applyKneadBlobDrag = ({ clipId, drag, x, y, pixelsPerSecond }: ApplyKneadBlobDragInput): void => {
    const dx = x - drag.x;
    const dy = y - drag.y;
    if (drag.hotspot === 'CENTER_UPPER' || drag.hotspot === 'CENTER_LOWER') {
        const centsOffset = Math.round((-dy / KNEAD_ROW_HEIGHT) * 100);
        const finalOffset = drag.hotspot === 'CENTER_UPPER' ? Math.round(centsOffset / 100) * 100 : centsOffset;
        if (finalOffset !== 0) {
            updateClipKneadState(clipId, (state) => ({
                ...state,
                blobs: state.blobs.map((blob) =>
                    blob.id === drag.blobId ? { ...blob, pitchCenterCents: drag.startCents + finalOffset } : blob
                ),
            }));
        }
    } else if (drag.hotspot === 'LEFT') {
        const timeOffset = dx / pixelsPerSecond;
        updateClipKneadState(clipId, (state) => ({
            ...state,
            blobs: state.blobs.map((blob) => {
                if (blob.id !== drag.blobId) {
                    return blob;
                }
                return {
                    ...blob,
                    startTime: Math.min(blob.endTime - 0.05, drag.startTime + timeOffset),
                };
            }),
        }));
    } else if (drag.hotspot === 'RIGHT') {
        const timeOffset = dx / pixelsPerSecond;
        updateClipKneadState(clipId, (state) => ({
            ...state,
            blobs: state.blobs.map((blob) => {
                if (blob.id !== drag.blobId) {
                    return blob;
                }
                return {
                    ...blob,
                    endTime: Math.max(blob.startTime + 0.05, drag.endTime + timeOffset),
                };
            }),
        }));
    }
};

type KneadGestureContext = UseKneadEditorGesturesOptions;

const handleKneadPointerDown = (context: KneadGestureContext, event: PointerEvent<HTMLCanvasElement>): void => {
    const {
        canvasRef,
        kneadState,
        visibleSourceWindow,
        pixelsPerSecond,
        dragStartRef,
        setIsDragging,
        setHoveredBlobId,
    } = context;
    const canvas = canvasRef.current;
    if (!kneadState || !canvas) {
        return;
    }
    const rect = canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const hit = findKneadBlobHit({
        kneadState,
        window: visibleSourceWindow,
        pixelsPerSecond,
        height: canvas.height,
        x,
        y,
    });
    if (!hit) {
        return;
    }
    setHoveredBlobId(hit.blob.id);
    const hotspot = getKneadHotspot({
        x,
        y,
        bx: hit.bx,
        by: hit.by,
        bw: hit.bw,
        bh: KNEAD_ROW_HEIGHT,
        handles: getBlobHandleVisibility(hit.blob, visibleSourceWindow),
    });
    dragStartRef.current = {
        x,
        y,
        blobId: hit.blob.id,
        hotspot,
        startCents: hit.blob.pitchCenterCents,
        startTime: hit.blob.startTime,
        endTime: hit.blob.endTime,
    };
    setIsDragging(true);
    canvas.setPointerCapture(event.pointerId);
};

const updateKneadHover = (context: KneadGestureContext, canvas: HTMLCanvasElement, x: number, y: number): void => {
    const { kneadState, visibleSourceWindow, pixelsPerSecond, setHoveredBlobId } = context;
    const hit = findKneadBlobHit({
        kneadState,
        window: visibleSourceWindow,
        pixelsPerSecond,
        height: canvas.height,
        x,
        y,
    });
    if (!hit) {
        setHoveredBlobId(null);
        canvas.style.cursor = 'crosshair';
        return;
    }
    setHoveredBlobId(hit.blob.id);
    const hotspot = getKneadHotspot({
        x,
        y,
        bx: hit.bx,
        by: hit.by,
        bw: hit.bw,
        bh: KNEAD_ROW_HEIGHT,
        handles: getBlobHandleVisibility(hit.blob, visibleSourceWindow),
    });
    canvas.style.cursor = getKneadCursorForHotspot(hotspot);
};

const handleKneadPointerMove = (context: KneadGestureContext, event: PointerEvent<HTMLCanvasElement>): void => {
    const { canvasRef, clipId, kneadState, pixelsPerSecond, dragStartRef, isDragging } = context;
    const canvas = canvasRef.current;
    if (!canvas) {
        return;
    }
    const rect = canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    if (!isDragging) {
        updateKneadHover(context, canvas, x, y);
        return;
    }
    const drag = dragStartRef.current;
    if (!drag || !kneadState) {
        return;
    }
    applyKneadBlobDrag({ clipId, drag, x, y, pixelsPerSecond });
};

const handleKneadPointerUp = (context: KneadGestureContext): void => {
    context.dragStartRef.current = null;
    context.setIsDragging(false);
};

export const createKneadEditorGestures = ({
    canvasRef,
    clipId,
    kneadState,
    visibleSourceWindow,
    pixelsPerSecond,
    dragStartRef,
    isDragging,
    setIsDragging,
    setHoveredBlobId,
}: UseKneadEditorGesturesOptions): {
    handlePointerDown: (event: PointerEvent<HTMLCanvasElement>) => void;
    handlePointerMove: (event: PointerEvent<HTMLCanvasElement>) => void;
    handlePointerUp: () => void;
} => {
    const context: KneadGestureContext = {
        canvasRef,
        clipId,
        kneadState,
        visibleSourceWindow,
        pixelsPerSecond,
        dragStartRef,
        isDragging,
        setIsDragging,
        setHoveredBlobId,
    };
    return {
        handlePointerDown: (event) => handleKneadPointerDown(context, event),
        handlePointerMove: (event) => handleKneadPointerMove(context, event),
        handlePointerUp: () => handleKneadPointerUp(context),
    };
};
