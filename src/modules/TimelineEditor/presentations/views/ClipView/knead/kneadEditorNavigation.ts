import {
    type Dispatch,
    type FocusEventHandler,
    type KeyboardEventHandler,
    type RefObject,
    type SetStateAction,
} from 'react';

import { type KneadClipState, type NoteBlob } from '#/modules/Knead/stores';

import { type PianoRollPointedSignal } from '../../../helpers/pianoRollPointedSignal';
import { type SourceWindow, getVisibleBlobSpan } from '../kneadWindowGeometry';

type CreateKneadEditorNavigationOptions = {
    canvasRef: RefObject<HTMLCanvasElement | null>;
    kneadState: KneadClipState | undefined;
    visibleSourceWindow: SourceWindow;
    pixelsPerSecond: number;
    hoveredBlobId: string | null;
    isDragging: boolean;
    /** Set while the display is still the focused element of a window that lost the focus. */
    heldFocusRef: RefObject<boolean>;
    setHoveredBlobId: Dispatch<SetStateAction<string | null>>;
    /** Scrolls a note into view when the keyboard walks to it. */
    revealBlob: (blob: NoteBlob) => void;
    pointed: PianoRollPointedSignal;
};

export type KneadEditorNavigation = {
    activeBlob: NoteBlob | undefined;
    handleCanvasFocus: FocusEventHandler<HTMLCanvasElement>;
    handleCanvasBlur: FocusEventHandler<HTMLCanvasElement>;
    handleCanvasPointerLeave: () => void;
    handleCanvasKeyDown: KeyboardEventHandler<HTMLCanvasElement>;
};

const getVisibleKneadBlobs = (
    kneadState: KneadClipState | undefined,
    visibleSourceWindow: SourceWindow,
    pixelsPerSecond: number
): NoteBlob[] => {
    if (!kneadState) {
        return [];
    }
    return kneadState.blobs
        .filter((blob) => getVisibleBlobSpan(blob, visibleSourceWindow, pixelsPerSecond) !== null)
        .sort((left, right) => left.startTime - right.startTime);
};

const getNextKneadBlobId = (
    visibleBlobs: NoteBlob[],
    currentBlobId: string | null,
    direction: 1 | -1
): string | null => {
    const firstBlob = visibleBlobs[0];
    const lastBlob = visibleBlobs[visibleBlobs.length - 1];
    if (!firstBlob || !lastBlob) {
        return currentBlobId;
    }
    const currentIndex = visibleBlobs.findIndex((blob) => blob.id === currentBlobId);
    if (currentIndex === -1) {
        if (direction > 0) {
            return firstBlob.id;
        }
        return lastBlob.id;
    }
    const nextIndex = (currentIndex + direction + visibleBlobs.length) % visibleBlobs.length;
    return visibleBlobs[nextIndex]?.id ?? currentBlobId;
};

export const createKneadEditorNavigation = ({
    canvasRef,
    kneadState,
    visibleSourceWindow,
    pixelsPerSecond,
    hoveredBlobId,
    isDragging,
    heldFocusRef,
    setHoveredBlobId,
    revealBlob,
    pointed,
}: CreateKneadEditorNavigationOptions): KneadEditorNavigation => {
    const visibleBlobs = getVisibleKneadBlobs(kneadState, visibleSourceWindow, pixelsPerSecond);
    const firstVisibleBlobId = visibleBlobs[0]?.id ?? null;
    const activeBlob = visibleBlobs.find((blob) => blob.id === hoveredBlobId);

    const handleCanvasFocus: FocusEventHandler<HTMLCanvasElement> = (event) => {
        // Coming back to the window is no new focus: the note and the view stay as they were left.
        if (heldFocusRef.current) {
            heldFocusRef.current = false;
            return;
        }
        setHoveredBlobId((current) => {
            if (current && visibleBlobs.some((blob) => blob.id === current)) {
                return current;
            }
            return firstVisibleBlobId;
        });
        // Only keyboard focus scrolls to its note; a click leaves the view where it is.
        const shownBlob = activeBlob ?? visibleBlobs[0];
        if (shownBlob && event.currentTarget.matches(':focus-visible')) {
            revealBlob(shownBlob);
        }
    };

    const handleCanvasBlur: FocusEventHandler<HTMLCanvasElement> = (event) => {
        heldFocusRef.current = document.activeElement === event.currentTarget;
        if (!heldFocusRef.current && !isDragging) {
            setHoveredBlobId(null);
        }
    };

    const handleCanvasPointerLeave = (): void => {
        pointed.set(null);
        if (!isDragging && document.activeElement !== canvasRef.current) {
            setHoveredBlobId(null);
        }
    };

    const handleCanvasKeyDown: KeyboardEventHandler<HTMLCanvasElement> = (event) => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') {
            return;
        }
        // Any scroll, a browser shortcut's too, would count as part of a held note's drag.
        if (isDragging) {
            event.preventDefault();
            return;
        }
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
            return;
        }
        if (visibleBlobs.length === 0) {
            return;
        }
        event.preventDefault();
        const direction: 1 | -1 = event.key === 'ArrowDown' ? 1 : -1;
        const nextBlobId = getNextKneadBlobId(visibleBlobs, hoveredBlobId, direction);
        setHoveredBlobId(nextBlobId);
        const nextBlob = visibleBlobs.find((blob) => blob.id === nextBlobId);
        if (nextBlob) {
            revealBlob(nextBlob);
        }
    };

    return {
        activeBlob,
        handleCanvasFocus,
        handleCanvasBlur,
        handleCanvasPointerLeave,
        handleCanvasKeyDown,
    };
};
