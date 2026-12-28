import { type PointerEvent as ReactPointerEvent, useEffect } from 'react';

import { hitTestKey } from './pianoModelGeometry';

export type PreviewGestures = Map<number, (() => void) | undefined>;

type OnPreviewHoldChange = ((held: boolean) => void) | undefined;

export function releasePreview(
    gestures: PreviewGestures,
    pointerId: number,
    onPreviewHoldChange: OnPreviewHoldChange
): void {
    if (!gestures.has(pointerId)) {
        return;
    }
    const release = gestures.get(pointerId);
    gestures.delete(pointerId);
    if (gestures.size === 0) {
        onPreviewHoldChange?.(false);
    }
    release?.();
}

type PreviewGestureOptions = {
    canvasRef: { current: HTMLCanvasElement | null };
    gesturesRef: { current: PreviewGestures };
    previewHoldChangeRef: { current: OnPreviewHoldChange };
    onPreviewNote: ((midiNote: number, velocity: number) => (() => void) | undefined) | undefined;
    visible: boolean;
};

type PreviewPointerHandlers = {
    onPointerDown: (event: ReactPointerEvent<HTMLCanvasElement>) => void;
    onPointerUp: (event: ReactPointerEvent<HTMLCanvasElement>) => void;
    onPointerCancel: (event: ReactPointerEvent<HTMLCanvasElement>) => void;
    onPointerLeave: (event: ReactPointerEvent<HTMLCanvasElement>) => void;
    onLostPointerCapture: (event: ReactPointerEvent<HTMLCanvasElement>) => void;
};

function canvasToPixel(canvas: HTMLCanvasElement, clientX: number, clientY: number): [number, number] {
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    return [(clientX - rect.left) * scaleX, (clientY - rect.top) * scaleY];
}

function beginPreviewGesture(options: PreviewGestureOptions, event: ReactPointerEvent<HTMLCanvasElement>): void {
    const gestures = options.gesturesRef.current;
    if (gestures.has(event.pointerId)) {
        return;
    }
    if (options.onPreviewNote === undefined) {
        return;
    }
    const canvas = options.canvasRef.current;
    if (canvas === null) {
        return;
    }
    // Capture is best-effort: if it silently no-ops the captured element
    // never receives pointerup, so the window-level fallback listener
    // installed in the effect below releases the note instead.
    try {
        event.currentTarget.setPointerCapture(event.pointerId);
    } catch (error) {
        // Capture unsupported/failed — fallback listener covers release.
        void error;
    }
    const [px, py] = canvasToPixel(canvas, event.clientX, event.clientY);
    const midi = hitTestKey(px, py, canvas.width, canvas.height);
    if (midi !== null) {
        const release = options.onPreviewNote(midi, 0.8);
        gestures.set(event.pointerId, release);
        if (gestures.size === 1) {
            options.previewHoldChangeRef.current?.(true);
        }
    }
}

function handlePreviewEnd(options: PreviewGestureOptions, event: ReactPointerEvent<HTMLCanvasElement>): void {
    releasePreview(options.gesturesRef.current, event.pointerId, options.previewHoldChangeRef.current);
}

export function usePianoModel3DPreview(options: PreviewGestureOptions): PreviewPointerHandlers {
    const { gesturesRef, previewHoldChangeRef, visible } = options;

    // Window events cover ordinary gesture endings when capture is unavailable.
    useEffect(() => {
        const gestures = gesturesRef.current;
        const releaseFromWindow = (event: PointerEvent): void =>
            releasePreview(gestures, event.pointerId, previewHoldChangeRef.current);
        const clearPreviewHolds = (): void => {
            for (const pointerId of [...gestures.keys()]) {
                releasePreview(gestures, pointerId, previewHoldChangeRef.current);
            }
        };
        window.addEventListener('pointerup', releaseFromWindow);
        window.addEventListener('pointercancel', releaseFromWindow);
        window.addEventListener('blur', clearPreviewHolds);
        return () => {
            window.removeEventListener('pointerup', releaseFromWindow);
            window.removeEventListener('pointercancel', releaseFromWindow);
            window.removeEventListener('blur', clearPreviewHolds);
            clearPreviewHolds();
        };
    }, [gesturesRef, previewHoldChangeRef]);

    useEffect(() => {
        if (!visible) {
            const gestures = gesturesRef.current;
            for (const pointerId of [...gestures.keys()]) {
                releasePreview(gestures, pointerId, previewHoldChangeRef.current);
            }
        }
    }, [visible, gesturesRef, previewHoldChangeRef]);

    return {
        onPointerDown: (event) => beginPreviewGesture(options, event),
        onPointerUp: (event) => handlePreviewEnd(options, event),
        onPointerCancel: (event) => handlePreviewEnd(options, event),
        onPointerLeave: (event) => handlePreviewEnd(options, event),
        onLostPointerCapture: (event) => handlePreviewEnd(options, event),
    };
}
