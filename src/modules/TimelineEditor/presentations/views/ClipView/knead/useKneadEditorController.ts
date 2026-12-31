import { type Dispatch, type RefObject, type SetStateAction, useEffect, useLayoutEffect, useRef } from 'react';

import { type KneadClipState, type NoteBlob, type PitchContour } from '#/modules/Knead/stores';

import { type PianoRollPointedSignal } from '../../../helpers/pianoRollPointedSignal';
import { type KneadDragState } from '../kneadWindowGeometry';

import { createKneadEditorGestures } from './kneadEditorGestures';
import { type KneadView } from './kneadEditorModel';
import { createKneadEditorNavigation, type KneadEditorNavigation } from './kneadEditorNavigation';
import { useKneadEditorAnalysis, type UseKneadEditorAnalysisResult } from './useKneadEditorAnalysis';

type KneadEditorControllerOptions = {
    canvasRef: RefObject<HTMLCanvasElement | null>;
    dragStartRef: RefObject<KneadDragState | null>;
    clipId: string;
    audioBufferId: string | undefined;
    fileId: string | undefined;
    hasKnead: boolean;
    kneadState: KneadClipState | undefined;
    contour: PitchContour | undefined;
    view: KneadView;
    revealBlob: (blob: NoteBlob) => void;
    hoveredBlobId: string | null;
    isDragging: boolean;
    setIsDragging: Dispatch<SetStateAction<boolean>>;
    setHoveredBlobId: Dispatch<SetStateAction<string | null>>;
    /** The row under the pointer, for the keys beside the rows. */
    pointed: PianoRollPointedSignal;
};

export type UseKneadEditorControllerResult = ReturnType<typeof createKneadEditorGestures> &
    UseKneadEditorAnalysisResult &
    KneadEditorNavigation;

export const useKneadEditorController = (options: KneadEditorControllerOptions): UseKneadEditorControllerResult => {
    const { analysisStatus, retryAnalysis } = useKneadEditorAnalysis({
        hasKnead: options.hasKnead,
        kneadState: options.kneadState,
        contour: options.contour,
        clipId: options.clipId,
        audioBufferId: options.audioBufferId,
        fileId: options.fileId,
    });
    const { dragStartRef, setIsDragging } = options;
    // A window that loses focus may never report the release; what was written stays, as on release.
    useEffect(() => {
        const endDrag = (): void => {
            dragStartRef.current = null;
            setIsDragging(false);
        };
        window.addEventListener('blur', endDrag);
        return () => window.removeEventListener('blur', endDrag);
    }, [dragStartRef, setIsDragging]);

    // With Knead off the notes are not on the display, so there is nothing to point at or drag.
    const editableState = options.hasKnead ? options.kneadState : undefined;

    const { clipId } = options;
    // A drag belongs to one note of one clip, and ends as soon as either is no longer on the display.
    useLayoutEffect(() => {
        const drag = dragStartRef.current;
        if (!drag) {
            return;
        }
        if (drag.clipId !== clipId || !editableState?.blobs.some((blob) => blob.id === drag.blobId)) {
            dragStartRef.current = null;
            setIsDragging(false);
        }
    }, [clipId, editableState, dragStartRef, setIsDragging]);
    const heldFocusRef = useRef(false);

    const { pointed } = options;
    const { scrollTop, rowHeight, height } = options.view;
    const hasNotes = (editableState?.blobs.length ?? 0) > 0;
    // A row that may have moved from under a resting pointer, or has lost its notes, is no longer pointed at.
    useLayoutEffect(() => {
        pointed.set(null);
    }, [pointed, clipId, hasNotes, scrollTop, rowHeight, height]);

    return {
        ...createKneadEditorGestures({
            canvasRef: options.canvasRef,
            clipId: options.clipId,
            kneadState: editableState,
            view: options.view,
            dragStartRef: options.dragStartRef,
            setIsDragging: options.setIsDragging,
            setHoveredBlobId: options.setHoveredBlobId,
            pointed,
        }),
        ...createKneadEditorNavigation({
            canvasRef: options.canvasRef,
            kneadState: editableState,
            visibleSourceWindow: options.view.window,
            pixelsPerSecond: options.view.pixelsPerSecond,
            hoveredBlobId: options.hoveredBlobId,
            isDragging: options.isDragging,
            heldFocusRef,
            setHoveredBlobId: options.setHoveredBlobId,
            revealBlob: options.revealBlob,
            pointed,
        }),
        analysisStatus,
        retryAnalysis,
    };
};
