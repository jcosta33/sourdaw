import { type MouseEvent, type RefObject, useEffect, useRef } from 'react';

export type CanvasPoint = { x: number; y: number };

/**
 * Caches the canvas bounding rect across pointer events. `getBoundingClientRect()`
 * forces a synchronous layout flush, so calling it on every 60+Hz pointer event is
 * expensive (finding #57). The cache is invalidated on resize, scroll and the pointer
 * events that can find the canvas in a new position.
 */
export function useTimelineCanvasGeometry(canvasRef: RefObject<HTMLCanvasElement | null>, surfaceVersion: number) {
    const canvasRectRef = useRef<DOMRect | null>(null);

    useEffect(() => {
        const canvas = canvasRef.current;
        const invalidate = (): void => {
            canvasRectRef.current = null;
        };
        invalidate();
        const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(invalidate) : null;
        if (canvas && observer) {
            observer.observe(canvas);
        }
        window.addEventListener('scroll', invalidate, { capture: true, passive: true });
        window.addEventListener('resize', invalidate, { passive: true });
        const movedSince = ['pointerenter', 'pointerdown', 'dragenter', 'drop'] as const;
        for (const type of movedSince) {
            canvas?.addEventListener(type, invalidate, { passive: true });
        }
        return () => {
            for (const type of movedSince) {
                canvas?.removeEventListener(type, invalidate);
            }
            observer?.disconnect();
            window.removeEventListener('scroll', invalidate, { capture: true });
            window.removeEventListener('resize', invalidate);
        };
    }, [canvasRef, surfaceVersion]);

    const getCanvasRect = (): DOMRect | null => {
        if (!canvasRectRef.current) {
            canvasRectRef.current = canvasRef.current?.getBoundingClientRect() ?? null;
        }
        return canvasRectRef.current;
    };

    const getCanvasCoords = (event: MouseEvent<HTMLCanvasElement>): CanvasPoint => {
        const rect = getCanvasRect();
        if (!rect) {
            return { x: 0, y: 0 };
        }
        return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    };

    const getReleasePoint = (event: MouseEvent<HTMLCanvasElement>): CanvasPoint => {
        const rect = getCanvasRect();
        const { x, y } = getCanvasCoords(event);
        if (!rect) {
            return { x, y };
        }
        return { x: Math.max(0, Math.min(rect.width, x)), y: Math.max(0, Math.min(rect.height - 1, y)) };
    };

    return { getCanvasRect, getCanvasCoords, getReleasePoint };
}
