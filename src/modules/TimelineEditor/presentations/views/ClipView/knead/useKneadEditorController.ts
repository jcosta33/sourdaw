import { type Dispatch, type RefObject, type SetStateAction } from 'react';

import { type KneadClipState, type NoteBlob, type PitchContour } from '#/modules/Knead/stores';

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
    // With Knead off the notes are not on the display, so there is nothing to point at or drag.
    const editableState = options.hasKnead ? options.kneadState : undefined;

    return {
        ...createKneadEditorGestures({
            canvasRef: options.canvasRef,
            clipId: options.clipId,
            kneadState: editableState,
            view: options.view,
            dragStartRef: options.dragStartRef,
            isDragging: options.isDragging,
            setIsDragging: options.setIsDragging,
            setHoveredBlobId: options.setHoveredBlobId,
        }),
        ...createKneadEditorNavigation({
            canvasRef: options.canvasRef,
            kneadState: editableState,
            visibleSourceWindow: options.view.window,
            pixelsPerSecond: options.view.pixelsPerSecond,
            hoveredBlobId: options.hoveredBlobId,
            isDragging: options.isDragging,
            setHoveredBlobId: options.setHoveredBlobId,
            revealBlob: options.revealBlob,
        }),
        analysisStatus,
        retryAnalysis,
    };
};
