import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { useFontRevision } from '#/components/useFontRevision';
import { useThemeRevision } from '#/components/useThemeRevision';

export type WaveformViewportSize = { width: number; height: number };

export type WaveformViewportFrame = WaveformViewportSize & { leftBeat: number };

type UseWaveformViewportOptions = {
    clipId: string;
    scrollerRef: RefObject<HTMLDivElement | null>;
    /** The truth of the view: the song beat at its left edge. The scroll position follows it. */
    leftBeatRef: RefObject<number>;
    contentStartBeat: number;
    contentEndBeat: number;
    beatWidth: number;
    shiftBeats: number;
    paint: (frame: WaveformViewportFrame) => void;
};

export const useWaveformViewport = (
    options: UseWaveformViewportOptions
): { size: WaveformViewportSize; spacerWidth: number; handleScroll: () => void } => {
    const { clipId, scrollerRef, leftBeatRef, contentStartBeat, contentEndBeat, beatWidth, shiftBeats, paint } =
        options;
    const [size, setSize] = useState<WaveformViewportSize>({ width: 0, height: 0 });
    const themeRevision = useThemeRevision();
    const fontRevision = useFontRevision();
    const shownClipRef = useRef<string | null>(null);
    const syncedScrollRef = useRef(0);
    const pendingFrameRef = useRef<number | null>(null);
    const paintRef = useRef(paint);
    const spacerWidth = Math.max(0, (contentEndBeat - contentStartBeat) * beatWidth);

    useLayoutEffect(() => {
        const scroller = scrollerRef.current;
        if (!scroller) {
            return undefined;
        }
        const measure = (): void => {
            const next = { width: scroller.clientWidth, height: scroller.clientHeight };
            setSize((current) => {
                if (current.width === next.width && current.height === next.height) {
                    return current;
                }
                return next;
            });
        };
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(scroller);
        return () => observer.disconnect();
    }, [scrollerRef]);

    useLayoutEffect(() => {
        if (shownClipRef.current !== clipId) {
            shownClipRef.current = clipId;
            leftBeatRef.current = contentStartBeat;
        }
        const scroller = scrollerRef.current;
        if (scroller) {
            scroller.scrollLeft = (leftBeatRef.current - contentStartBeat) * beatWidth;
            syncedScrollRef.current = scroller.scrollLeft;
        }
    }, [clipId, contentStartBeat, spacerWidth, beatWidth, shiftBeats, size, scrollerRef, leftBeatRef]);

    useLayoutEffect(() => {
        paintRef.current = paint;
        const scroller = scrollerRef.current;
        if (scroller) {
            paint({ width: scroller.clientWidth, height: scroller.clientHeight, leftBeat: leftBeatRef.current });
        }
    }, [paint, size, themeRevision, fontRevision, scrollerRef, leftBeatRef]);

    useEffect(
        () => () => {
            if (pendingFrameRef.current !== null) {
                cancelAnimationFrame(pendingFrameRef.current);
            }
        },
        []
    );

    const handleScroll = (): void => {
        const scroller = scrollerRef.current;
        if (!scroller || scroller.scrollLeft === syncedScrollRef.current) {
            return;
        }
        syncedScrollRef.current = scroller.scrollLeft;
        leftBeatRef.current = contentStartBeat + scroller.scrollLeft / beatWidth;
        if (pendingFrameRef.current !== null) {
            return;
        }
        pendingFrameRef.current = requestAnimationFrame(() => {
            pendingFrameRef.current = null;
            paintRef.current({
                width: scroller.clientWidth,
                height: scroller.clientHeight,
                leftBeat: leftBeatRef.current,
            });
        });
    };

    return { size, spacerWidth, handleScroll };
};
