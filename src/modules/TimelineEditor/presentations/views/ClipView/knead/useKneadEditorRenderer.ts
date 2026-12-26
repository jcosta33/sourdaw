import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

import { useFontRevision } from '#/components/useFontRevision';
import { type KneadClipState, type PitchContour } from '#/modules/Knead/stores';
import { playheadPositionRef, type TempoMapStoreState, type TransportState } from '#/modules/Transport/stores';
import { secondsBetweenBeats } from '#/modules/Transport/useCases';

import { drawKneadCanvas, type KneadCanvasFrame } from '../../../renderers/knead/kneadCanvasRenderer';
import {
    getBackingCanvasWidth,
    getLogicalCanvasWidth,
    type KneadDragState,
    type SourceWindow,
} from '../kneadWindowGeometry';

export type KneadEditorRenderState = {
    kneadState: KneadClipState | undefined;
    zoom: number;
    transportState: TransportState;
    contour: PitchContour | undefined;
    hoveredBlobId: string | null;
    tempoChanges: TempoMapStoreState['changes'];
    clipStartBeat: number;
    windowStartSeconds: number;
    windowDurationSeconds: number;
};

type KneadPaintedSignature = {
    kneadState: KneadClipState | undefined;
    contour: PitchContour | undefined;
    zoom: number;
    draggedBlobId: string | null;
    hoveredBlobId: string | null;
    width: number;
    backingWidth: number;
    height: number;
    isPlaying: boolean;
    playheadBeat: number;
    tempo: number;
    tempoChanges: TempoMapStoreState['changes'];
    clipStartBeat: number;
    windowStartSeconds: number;
    windowDurationSeconds: number;
};

type KneadPaintBase = {
    signature: KneadPaintedSignature;
    state: KneadEditorRenderState;
    width: number;
    height: number;
    backingWidth: number;
    pixelsPerSecond: number;
    window: SourceWindow;
    draggedBlobId: string | null;
    playheadBeat: number;
    backgroundColor: string;
    accentColor: string;
};

type BuildKneadPaintInput = {
    state: KneadEditorRenderState;
    canvas: HTMLCanvasElement;
    dragStart: KneadDragState | null;
    backgroundColor: string;
    accentColor: string;
};

type BuildKneadSignatureInput = {
    state: KneadEditorRenderState;
    playheadBeat: number;
    width: number;
    backingWidth: number;
    height: number;
    draggedBlobId: string | null;
};

type KneadRenderOptions = {
    canvasRef: RefObject<HTMLCanvasElement | null>;
    hasKnead: boolean;
    stateRef: RefObject<KneadEditorRenderState>;
    dragStartRef: RefObject<KneadDragState | null>;
    zoom: number;
    windowDurationSeconds: number;
};

export const useKneadEditorStateRef = (state: KneadEditorRenderState): RefObject<KneadEditorRenderState> => {
    const {
        kneadState,
        zoom,
        transportState,
        contour,
        hoveredBlobId,
        tempoChanges,
        clipStartBeat,
        windowStartSeconds,
        windowDurationSeconds,
    } = state;
    const stateRef = useRef(state);
    useEffect(() => {
        stateRef.current = {
            kneadState,
            zoom,
            transportState,
            contour,
            hoveredBlobId,
            tempoChanges,
            clipStartBeat,
            windowStartSeconds,
            windowDurationSeconds,
        };
    }, [
        kneadState,
        zoom,
        transportState,
        contour,
        hoveredBlobId,
        tempoChanges,
        clipStartBeat,
        windowStartSeconds,
        windowDurationSeconds,
    ]);
    return stateRef;
};

const buildKneadPaintedSignature = (input: BuildKneadSignatureInput): KneadPaintedSignature => ({
    kneadState: input.state.kneadState,
    contour: input.state.contour,
    zoom: input.state.zoom,
    draggedBlobId: input.draggedBlobId,
    hoveredBlobId: input.state.hoveredBlobId,
    width: input.width,
    backingWidth: input.backingWidth,
    height: input.height,
    isPlaying: input.state.transportState.isPlaying,
    playheadBeat: input.playheadBeat,
    tempo: input.state.transportState.tempo,
    tempoChanges: input.state.tempoChanges,
    clipStartBeat: input.state.clipStartBeat,
    windowStartSeconds: input.state.windowStartSeconds,
    windowDurationSeconds: input.state.windowDurationSeconds,
});

const sameKneadBlobPaint = (last: KneadPaintedSignature, next: KneadPaintedSignature): boolean =>
    last.kneadState === next.kneadState &&
    last.contour === next.contour &&
    last.zoom === next.zoom &&
    last.draggedBlobId === next.draggedBlobId &&
    last.hoveredBlobId === next.hoveredBlobId;

const sameKneadCanvasPaint = (last: KneadPaintedSignature, next: KneadPaintedSignature): boolean =>
    last.width === next.width &&
    last.backingWidth === next.backingWidth &&
    last.height === next.height &&
    last.isPlaying === next.isPlaying &&
    last.playheadBeat === next.playheadBeat &&
    last.tempo === next.tempo;

const sameKneadWindowPaint = (last: KneadPaintedSignature, next: KneadPaintedSignature): boolean =>
    last.tempoChanges === next.tempoChanges &&
    last.clipStartBeat === next.clipStartBeat &&
    last.windowStartSeconds === next.windowStartSeconds &&
    last.windowDurationSeconds === next.windowDurationSeconds;

const isKneadPaintUnchanged = (last: KneadPaintedSignature | null, next: KneadPaintedSignature): boolean => {
    if (last === null) {
        return false;
    }
    if (!sameKneadBlobPaint(last, next)) {
        return false;
    }
    if (!sameKneadCanvasPaint(last, next)) {
        return false;
    }
    return sameKneadWindowPaint(last, next);
};

const resolveKneadPlayheadX = (
    state: KneadEditorRenderState,
    playheadBeat: number,
    pixelsPerSecond: number
): number | null => {
    if (!state.transportState.isPlaying && playheadBeat <= 0) {
        return null;
    }
    const playheadSeconds = secondsBetweenBeats(
        state.tempoChanges,
        state.clipStartBeat,
        playheadBeat,
        state.transportState.tempo
    );
    if (playheadSeconds < 0 || playheadSeconds > state.windowDurationSeconds) {
        return null;
    }
    return playheadSeconds * pixelsPerSecond;
};

const buildKneadPaintBase = ({
    state,
    canvas,
    dragStart,
    backgroundColor,
    accentColor,
}: BuildKneadPaintInput): KneadPaintBase => {
    const { zoom, transportState, windowStartSeconds, windowDurationSeconds } = state;
    const pixelsPerSecond = 300 * zoom;
    const window: SourceWindow = {
        startSeconds: windowStartSeconds,
        endSeconds: windowStartSeconds + windowDurationSeconds,
    };
    const playheadBeat = transportState.isPlaying ? playheadPositionRef.current : transportState.playheadPosition;
    const width = getLogicalCanvasWidth(windowDurationSeconds, zoom);
    const backingWidth = canvas.width;
    const height = canvas.height;
    const draggedBlobId = dragStart?.blobId ?? null;
    const signature = buildKneadPaintedSignature({
        state,
        playheadBeat,
        width,
        backingWidth,
        height,
        draggedBlobId,
    });
    return {
        signature,
        state,
        width,
        height,
        backingWidth,
        pixelsPerSecond,
        window,
        draggedBlobId,
        playheadBeat,
        backgroundColor,
        accentColor,
    };
};

const buildKneadCanvasFrame = (base: KneadPaintBase): KneadCanvasFrame => ({
    width: base.width,
    height: base.height,
    backingWidth: base.backingWidth,
    pixelsPerSecond: base.pixelsPerSecond,
    window: base.window,
    kneadState: base.state.kneadState,
    contour: base.state.contour,
    hoveredBlobId: base.state.hoveredBlobId,
    draggedBlobId: base.draggedBlobId,
    backgroundColor: base.backgroundColor,
    accentColor: base.accentColor,
    playheadX: resolveKneadPlayheadX(base.state, base.playheadBeat, base.pixelsPerSecond),
});

const resizeKneadCanvas = (canvas: HTMLCanvasElement, windowDurationSeconds: number, zoom: number): void => {
    const parent = canvas.parentElement;
    if (!parent) {
        return;
    }
    const logicalWidth = getLogicalCanvasWidth(windowDurationSeconds, zoom);
    const nextHeight = parent.clientHeight;
    const nextWidth = getBackingCanvasWidth(logicalWidth, nextHeight);
    const nextStyleWidth = `${logicalWidth}px`;
    const nextStyleHeight = `${nextHeight}px`;
    if (canvas.style.width !== nextStyleWidth) {
        canvas.style.width = nextStyleWidth;
    }
    if (canvas.style.height !== nextStyleHeight) {
        canvas.style.height = nextStyleHeight;
    }
    if (canvas.width !== nextWidth) {
        canvas.width = nextWidth;
    }
    if (canvas.height !== nextHeight) {
        canvas.height = nextHeight;
    }
};

export const useKneadEditorRenderer = ({
    canvasRef,
    hasKnead,
    stateRef,
    dragStartRef,
    zoom,
    windowDurationSeconds,
}: KneadRenderOptions): void => {
    const fontRevision = useFontRevision();
    useEffect(() => {
        if (!hasKnead) {
            return undefined;
        }
        const canvas = canvasRef.current;
        if (!canvas) {
            return undefined;
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            return undefined;
        }
        const style = getComputedStyle(document.documentElement);
        const backgroundColor = `hsl(${style.getPropertyValue('--color-surface-sunken') || '0, 0%, 8%'})`;
        const accentColor = `hsl(${style.getPropertyValue('--color-accent-orange') || '24, 100%, 50%'})`;
        let animationFrameId: number;
        let lastPainted: KneadPaintedSignature | null = null;
        const handleContextRestored = (): void => {
            lastPainted = null;
        };
        canvas.addEventListener('contextrestored', handleContextRestored);
        const render = (): void => {
            const paint = buildKneadPaintBase({
                state: stateRef.current,
                canvas,
                dragStart: dragStartRef.current,
                backgroundColor,
                accentColor,
            });
            if (isKneadPaintUnchanged(lastPainted, paint.signature)) {
                animationFrameId = requestAnimationFrame(render);
                return;
            }
            lastPainted = paint.signature;
            drawKneadCanvas(ctx, buildKneadCanvasFrame(paint));
            animationFrameId = requestAnimationFrame(render);
        };
        render();
        return () => {
            cancelAnimationFrame(animationFrameId);
            canvas.removeEventListener('contextrestored', handleContextRestored);
        };
    }, [hasKnead, canvasRef, stateRef, dragStartRef, fontRevision]);

    useLayoutEffect(() => {
        const resizeCanvas = (): void => {
            const canvas = canvasRef.current;
            if (!canvas) {
                return;
            }
            resizeKneadCanvas(canvas, windowDurationSeconds, zoom);
        };
        resizeCanvas();
        window.addEventListener('resize', resizeCanvas);
        return () => window.removeEventListener('resize', resizeCanvas);
    }, [zoom, windowDurationSeconds, canvasRef]);
};
