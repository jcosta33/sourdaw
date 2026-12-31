import { type Dispatch, type PointerEvent, type RefObject, type SetStateAction } from 'react';

import { type KneadClipState } from '#/modules/Knead/stores';
import { updateClipKneadState } from '#/modules/Knead/useCases';

import { getBlobHandleVisibility, type KneadDragState, type KneadHotspot } from '../kneadWindowGeometry';

import { type KneadView } from './kneadEditorModel';
import { findKneadBlobHit, getKneadCursorForHotspot, getKneadHotspot } from './kneadGestureModel';

type UseKneadEditorGesturesOptions = {
    canvasRef: RefObject<HTMLCanvasElement | null>;
    clipId: string;
    kneadState: KneadClipState | undefined;
    view: KneadView;
    dragStartRef: RefObject<KneadDragState | null>;
    setIsDragging: Dispatch<SetStateAction<boolean>>;
    setHoveredBlobId: Dispatch<SetStateAction<string | null>>;
};

type ApplyKneadBlobDragInput = {
    clipId: string;
    drag: KneadDragState;
    x: number;
    y: number;
    view: KneadView;
    standingCents: number;
};

const applyKneadBlobDrag = ({ clipId, drag, x, y, view, standingCents }: ApplyKneadBlobDragInput): void => {
    const dx = x - drag.x;
    const dy = y - drag.y;
    if (drag.hotspot === 'CENTER_UPPER' || drag.hotspot === 'CENTER_LOWER') {
        const centsOffset = Math.round((-dy / view.rowHeight) * 100);
        const finalOffset = drag.hotspot === 'CENTER_UPPER' ? Math.round(centsOffset / 100) * 100 : centsOffset;
        const wantedCents = drag.startCents + finalOffset;
        if (wantedCents !== standingCents) {
            updateClipKneadState(clipId, (state) => ({
                ...state,
                blobs: state.blobs.map((blob) =>
                    blob.id === drag.blobId ? { ...blob, pitchCenterCents: wantedCents } : blob
                ),
            }));
        }
    } else if (drag.hotspot === 'LEFT') {
        const timeOffset = dx / view.pixelsPerSecond;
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
    } else {
        const timeOffset = dx / view.pixelsPerSecond;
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

type KneadPointer = { x: number; y: number };

// Read from the canvas, which stays put while the view scrolls under it.
const readKneadPointer = (canvas: HTMLCanvasElement, event: PointerEvent<HTMLCanvasElement>): KneadPointer => {
    const rect = canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
};

type KneadGrab = { blob: KneadClipState['blobs'][number]; hotspot: KneadHotspot };

const readKneadGrab = (context: KneadGestureContext, { x, y }: KneadPointer): KneadGrab | null => {
    const { kneadState, view } = context;
    const hit = findKneadBlobHit({ kneadState, view, x, y });
    if (!hit) {
        return null;
    }
    const hotspot = getKneadHotspot({
        x,
        y,
        bx: hit.bx,
        by: hit.by,
        bw: hit.bw,
        handles: getBlobHandleVisibility(hit.blob, view.window),
    });
    return { blob: hit.blob, hotspot };
};

const handleKneadPointerDown = (context: KneadGestureContext, event: PointerEvent<HTMLCanvasElement>): void => {
    const { canvasRef, clipId, view, dragStartRef, setIsDragging, setHoveredBlobId } = context;
    const canvas = canvasRef.current;
    if (!canvas || event.button !== 0 || dragStartRef.current) {
        return;
    }
    const pointer = readKneadPointer(canvas, event);
    const grabbed = readKneadGrab(context, pointer);
    if (!grabbed) {
        return;
    }
    setHoveredBlobId(grabbed.blob.id);
    // Stored in content pixels, so a scroll during the drag moves the note with the pointer.
    dragStartRef.current = {
        x: pointer.x + view.scrollLeft,
        y: pointer.y + view.scrollTop,
        blobId: grabbed.blob.id,
        clipId,
        pointerId: event.pointerId,
        hotspot: grabbed.hotspot,
        startCents: grabbed.blob.pitchCenterCents,
        startTime: grabbed.blob.startTime,
        endTime: grabbed.blob.endTime,
    };
    setIsDragging(true);
    canvas.setPointerCapture(event.pointerId);
};

const updateKneadHover = (context: KneadGestureContext, canvas: HTMLCanvasElement, pointer: KneadPointer): void => {
    const grabbed = readKneadGrab(context, pointer);
    if (!grabbed) {
        context.setHoveredBlobId(null);
        canvas.style.cursor = 'crosshair';
        return;
    }
    context.setHoveredBlobId(grabbed.blob.id);
    canvas.style.cursor = getKneadCursorForHotspot(grabbed.hotspot);
};

const endKneadDrag = (context: KneadGestureContext): void => {
    context.dragStartRef.current = null;
    context.setIsDragging(false);
};

const handleKneadPointerMove = (context: KneadGestureContext, event: PointerEvent<HTMLCanvasElement>): void => {
    const { canvasRef, clipId, kneadState, view, dragStartRef } = context;
    const canvas = canvasRef.current;
    if (!canvas) {
        return;
    }
    const pointer = readKneadPointer(canvas, event);
    const drag = dragStartRef.current;
    if (!drag) {
        updateKneadHover(context, canvas, pointer);
        return;
    }
    if (event.pointerId !== drag.pointerId) {
        return;
    }
    const note = kneadState?.blobs.find((blob) => blob.id === drag.blobId);
    if (drag.clipId !== clipId || !note) {
        endKneadDrag(context);
        return;
    }
    applyKneadBlobDrag({
        clipId,
        drag,
        x: pointer.x + view.scrollLeft,
        y: pointer.y + view.scrollTop,
        view,
        standingCents: note.pitchCenterCents,
    });
};

/** Release, cancel and lost capture: only the pointer that holds the note ends the drag. */
const handleKneadPointerUp = (context: KneadGestureContext, event: PointerEvent<HTMLCanvasElement>): void => {
    const drag = context.dragStartRef.current;
    if (drag && drag.pointerId !== event.pointerId) {
        return;
    }
    endKneadDrag(context);
};

export const createKneadEditorGestures = ({
    canvasRef,
    clipId,
    kneadState,
    view,
    dragStartRef,
    setIsDragging,
    setHoveredBlobId,
}: UseKneadEditorGesturesOptions): {
    handlePointerDown: (event: PointerEvent<HTMLCanvasElement>) => void;
    handlePointerMove: (event: PointerEvent<HTMLCanvasElement>) => void;
    handlePointerUp: (event: PointerEvent<HTMLCanvasElement>) => void;
} => {
    const context: KneadGestureContext = {
        canvasRef,
        clipId,
        kneadState,
        view,
        dragStartRef,
        setIsDragging,
        setHoveredBlobId,
    };
    return {
        handlePointerDown: (event) => handleKneadPointerDown(context, event),
        handlePointerMove: (event) => handleKneadPointerMove(context, event),
        handlePointerUp: (event) => handleKneadPointerUp(context, event),
    };
};
