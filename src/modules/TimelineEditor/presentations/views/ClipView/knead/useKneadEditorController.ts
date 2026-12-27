import { type Dispatch, type RefObject, type SetStateAction } from 'react';

import { type KneadClipState, type PitchContour } from '#/modules/Knead/stores';
import { type TempoMapStoreState, type TransportState } from '#/modules/Transport/stores';

import { type KneadDragState } from '../kneadWindowGeometry';

import { createKneadEditorGestures } from './kneadEditorGestures';
import { useKneadEditorAnalysis, type UseKneadEditorAnalysisResult } from './useKneadEditorAnalysis';
import { useKneadEditorRenderer, useKneadEditorStateRef } from './useKneadEditorRenderer';

type KneadEditorControllerOptions = {
    canvasRef: RefObject<HTMLCanvasElement | null>;
    dragStartRef: RefObject<KneadDragState | null>;
    clipId: string;
    audioBufferId: string | undefined;
    fileId: string | undefined;
    hasKnead: boolean;
    kneadState: KneadClipState | undefined;
    contour: PitchContour | undefined;
    zoom: number;
    transportState: TransportState;
    tempoChanges: TempoMapStoreState['changes'];
    clipStartBeat: number;
    windowStartSeconds: number;
    windowDurationSeconds: number;
    hoveredBlobId: string | null;
    isDragging: boolean;
    setIsDragging: Dispatch<SetStateAction<boolean>>;
    setHoveredBlobId: Dispatch<SetStateAction<string | null>>;
};

export const useKneadEditorController = (
    options: KneadEditorControllerOptions
): ReturnType<typeof createKneadEditorGestures> & UseKneadEditorAnalysisResult => {
    const stateRef = useKneadEditorStateRef({
        kneadState: options.kneadState,
        zoom: options.zoom,
        transportState: options.transportState,
        contour: options.contour,
        hoveredBlobId: options.hoveredBlobId,
        tempoChanges: options.tempoChanges,
        clipStartBeat: options.clipStartBeat,
        windowStartSeconds: options.windowStartSeconds,
        windowDurationSeconds: options.windowDurationSeconds,
    });
    const { analysisStatus, retryAnalysis } = useKneadEditorAnalysis({
        hasKnead: options.hasKnead,
        kneadState: options.kneadState,
        contour: options.contour,
        clipId: options.clipId,
        audioBufferId: options.audioBufferId,
        fileId: options.fileId,
    });
    useKneadEditorRenderer({
        canvasRef: options.canvasRef,
        hasKnead: options.hasKnead,
        stateRef,
        dragStartRef: options.dragStartRef,
        zoom: options.zoom,
        windowDurationSeconds: options.windowDurationSeconds,
    });
    return {
        ...createKneadEditorGestures({
            canvasRef: options.canvasRef,
            clipId: options.clipId,
            kneadState: options.kneadState,
            visibleSourceWindow: {
                startSeconds: options.windowStartSeconds,
                endSeconds: options.windowStartSeconds + options.windowDurationSeconds,
            },
            pixelsPerSecond: 300 * options.zoom,
            dragStartRef: options.dragStartRef,
            isDragging: options.isDragging,
            setIsDragging: options.setIsDragging,
            setHoveredBlobId: options.setHoveredBlobId,
        }),
        analysisStatus,
        retryAnalysis,
    };
};
