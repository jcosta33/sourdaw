import {
    type Dispatch,
    type MouseEvent,
    type PointerEvent,
    type RefObject,
    type SetStateAction,
    useEffect,
    useRef,
    useState,
} from 'react';

import { addManualWarpMarker, removeWarpMarker } from '#/modules/Arrangement/useCases';

import { useWarpMarkerDragPreview } from '../../../hooks/useWarpMarkerDragPreview';

import { type WaveformWarpState } from './waveformModel';

type WaveformMarkerDragState = {
    id: string;
    startX: number;
    startOriginalBeat: number;
    startWarpedBeat: number;
};

type UseWaveformMarkerDragOptions = {
    clipId: string;
    canvasRef: RefObject<HTMLCanvasElement | null>;
    containerRef: RefObject<HTMLDivElement | null>;
    storedWarpState: WaveformWarpState;
    beatWidth: number;
};

type WaveformMarkerDragContext = {
    clipId: string;
    canvasRef: RefObject<HTMLCanvasElement | null>;
    containerRef: RefObject<HTMLDivElement | null>;
    beatWidth: number;
    warpState: WaveformWarpState;
    markerDrag: ReturnType<typeof useWarpMarkerDragPreview>;
    draggingMarkerRef: RefObject<WaveformMarkerDragState | null>;
    didDragRef: RefObject<boolean>;
    setIsDraggingMarker: Dispatch<SetStateAction<boolean>>;
};

type WaveformMarkerPointer = { clientX: number };

const getWaveformCanvasX = (
    canvasRef: RefObject<HTMLCanvasElement | null>,
    containerRef: RefObject<HTMLDivElement | null>,
    event: WaveformMarkerPointer
): number => {
    const canvas = canvasRef.current;
    if (!canvas) {
        return 0;
    }
    const rect = canvas.getBoundingClientRect();
    return event.clientX - rect.left + (containerRef.current?.scrollLeft ?? 0);
};

const hitTestWaveformMarker = (
    warpState: WaveformWarpState,
    beatWidth: number,
    x: number
): WaveformWarpState['markers'][number] | null =>
    warpState.markers.find((marker) => Math.abs(marker.warpedBeat * beatWidth - x) < 8) ?? null;

const handleMarkerPointerDown = (context: WaveformMarkerDragContext, event: PointerEvent<HTMLCanvasElement>): void => {
    if (!context.warpState.enabled) {
        return;
    }
    const x = getWaveformCanvasX(context.canvasRef, context.containerRef, event);
    const hit = hitTestWaveformMarker(context.warpState, context.beatWidth, x);
    if (!hit) {
        return;
    }
    context.markerDrag.begin(hit.id);
    context.draggingMarkerRef.current = {
        id: hit.id,
        startX: x,
        startOriginalBeat: hit.originalBeat,
        startWarpedBeat: hit.warpedBeat,
    };
    context.didDragRef.current = false;
    context.setIsDraggingMarker(true);
    (event.target as HTMLCanvasElement).setPointerCapture(event.pointerId);
    event.preventDefault();
};

const handleMarkerPointerMove = (context: WaveformMarkerDragContext, event: PointerEvent<HTMLCanvasElement>): void => {
    const drag = context.draggingMarkerRef.current;
    if (!drag) {
        return;
    }
    const x = getWaveformCanvasX(context.canvasRef, context.containerRef, event);
    const dx = Math.abs(x - drag.startX);
    if (dx > 4) {
        context.didDragRef.current = true;
    }
    if (context.didDragRef.current) {
        const newBeat = Math.max(0, x / context.beatWidth);
        context.markerDrag.move(drag.id, newBeat);
    }
};

const endMarkerDrag = (context: WaveformMarkerDragContext): void => {
    context.draggingMarkerRef.current = null;
    context.setIsDraggingMarker(false);
};

const cancelMarkerDrag = (context: WaveformMarkerDragContext): void => {
    context.markerDrag.cancel();
    endMarkerDrag(context);
};

const finishMarkerDrag = (context: WaveformMarkerDragContext): void => {
    const drag = context.draggingMarkerRef.current;
    if (!drag) {
        return;
    }
    endMarkerDrag(context);
    context.markerDrag.release(drag.id);
};

const handleMarkerDoubleClick = (context: WaveformMarkerDragContext, event: MouseEvent<HTMLCanvasElement>): void => {
    if (!context.warpState.enabled || context.didDragRef.current) {
        return;
    }
    const canvas = context.canvasRef.current;
    if (!canvas) {
        return;
    }
    const x = getWaveformCanvasX(context.canvasRef, context.containerRef, event);
    const beat = x / context.beatWidth;
    const hitMarker = hitTestWaveformMarker(context.warpState, context.beatWidth, x);
    if (hitMarker) {
        void removeWarpMarker(context.clipId, hitMarker.id);
        return;
    }
    void addManualWarpMarker({ clipId: context.clipId, beat });
};

export const useWaveformMarkerDrag = (
    options: UseWaveformMarkerDragOptions
): {
    warpState: WaveformWarpState;
    isDraggingMarker: boolean;
    handlePointerDown: (event: PointerEvent<HTMLCanvasElement>) => void;
    handlePointerMove: (event: PointerEvent<HTMLCanvasElement>) => void;
    finishMarkerDrag: () => void;
    cancelMarkerDrag: () => void;
    handleDoubleClick: (event: MouseEvent<HTMLCanvasElement>) => void;
} => {
    const { clipId, canvasRef, containerRef, storedWarpState, beatWidth } = options;
    const markerDrag = useWarpMarkerDragPreview(clipId);
    const warpState = markerDrag.overlay(storedWarpState);
    const draggingMarkerRef = useRef<WaveformMarkerDragState | null>(null);
    const [isDraggingMarker, setIsDraggingMarker] = useState(false);
    const didDragRef = useRef(false);

    useEffect(() => {
        didDragRef.current = false;
        draggingMarkerRef.current = null;
    }, [clipId]);

    const context: WaveformMarkerDragContext = {
        clipId,
        canvasRef,
        containerRef,
        beatWidth,
        warpState,
        markerDrag,
        draggingMarkerRef,
        didDragRef,
        setIsDraggingMarker,
    };
    return {
        warpState,
        isDraggingMarker,
        handlePointerDown: (event) => handleMarkerPointerDown(context, event),
        handlePointerMove: (event) => handleMarkerPointerMove(context, event),
        finishMarkerDrag: () => finishMarkerDrag(context),
        cancelMarkerDrag: () => cancelMarkerDrag(context),
        handleDoubleClick: (event) => handleMarkerDoubleClick(context, event),
    };
};
