import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { useFontRevision } from '#/components/useFontRevision';
import { useThemeRevision } from '#/components/useThemeRevision';

import { type LaneCanvasTarget } from '../renderers/notePropertyLane/laneCanvas';

export type LaneCanvasHandle = {
    canvasRef: RefObject<HTMLCanvasElement | null>;
    containerRef: RefObject<HTMLDivElement | null>;
    /** The container's measured height, following resizes; 0 until it is laid out. */
    height: number;
    /** The container's measured width; 0 until it is laid out. */
    width: number;
};

/**
 * Owns a lane's canvas and container refs and paints when the painter, the fonts or the theme change,
 * on scroll and on resize.
 * Passive, not layout: React attaches a host ref only after the layout effects of everything below it
 * have run, so `scrollRef` — owned by an ancestor — is still null during this hook's layout phase. A
 * passive effect runs after the whole commit, when it is attached.
 */
export const useLaneCanvas = (
    scrollRef: RefObject<HTMLElement | null>,
    paint: (target: LaneCanvasTarget) => void
): LaneCanvasHandle => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const containerRef = useRef<HTMLDivElement>(null);
    const paintRef = useRef(paint);
    const [height, setHeight] = useState(0);
    const [width, setWidth] = useState(0);
    const fontRevision = useFontRevision();
    const themeRevision = useThemeRevision();

    useLayoutEffect(() => {
        const container = containerRef.current;
        if (container) {
            setHeight(container.getBoundingClientRect().height);
            setWidth(container.getBoundingClientRect().width);
        }
    });

    // Not after every render: measuring, dragging a handle and the like render the lane again without
    // changing the picture. The revisions are not read, but a new font or theme does change it.
    useEffect(() => {
        paintRef.current = paint;
        const canvas = canvasRef.current;
        const container = containerRef.current;
        if (canvas && container) {
            paint({ canvas, container, scrollElement: scrollRef.current });
        }
    }, [paint, scrollRef, fontRevision, themeRevision]);

    // Invariant: the ancestor that owns `scrollRef` mounts its element in the
    // same commit as this lane and never swaps the DOM node behind the same ref.
    useEffect(() => {
        const scrollEl = scrollRef.current;
        if (!scrollEl) {
            return undefined;
        }

        const repaint = (): void => {
            const canvas = canvasRef.current;
            const container = containerRef.current;
            if (canvas && container) {
                paintRef.current({ canvas, container, scrollElement: scrollEl });
            }
        };
        const resize = (): void => {
            const container = containerRef.current;
            if (container) {
                const rect = container.getBoundingClientRect();
                setHeight(rect.height);
                setWidth(rect.width);
            }
            repaint();
        };

        // The drawn window moves with the scroll offset and its size with the
        // panel, so both have to repaint — neither goes through React.
        let observer: ResizeObserver | null = null;
        scrollEl.addEventListener('scroll', repaint, { passive: true });
        if (typeof ResizeObserver !== 'undefined') {
            observer = new ResizeObserver(resize);
            observer.observe(scrollEl);
        }
        return () => {
            scrollEl.removeEventListener('scroll', repaint);
            observer?.disconnect();
        };
    }, [scrollRef]);

    return { canvasRef, containerRef, height, width };
};
