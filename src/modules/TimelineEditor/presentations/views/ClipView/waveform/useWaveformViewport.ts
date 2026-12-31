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
    /** False while the recording or the clip is still unknown and the content is a stand-in. */
    hasContent: boolean;
    /** Where the view of a clip begins. */
    openingBeat: number;
    contentStartBeat: number;
    contentEndBeat: number;
    beatWidth: number;
    shiftBeats: number;
    paint: (frame: WaveformViewportFrame) => void;
};

type ScrollStep = {
    leftBeat: number;
    scrollLeft: number;
    previousScrollLeft: number;
    maxScrollLeft: number;
    contentStartBeat: number;
    beatWidth: number;
};

// The view can stand off the content, so a scroll moves it by what was scrolled; scrolling into an end lands on it.
function scrolledLeftBeat(step: ScrollStep): number {
    const { leftBeat, scrollLeft, previousScrollLeft, maxScrollLeft, contentStartBeat, beatWidth } = step;
    const reachedStart = scrollLeft <= 0 && scrollLeft < previousScrollLeft;
    const reachedEnd = scrollLeft >= maxScrollLeft - 1 && scrollLeft > previousScrollLeft;
    if (reachedStart || reachedEnd) {
        return contentStartBeat + scrollLeft / beatWidth;
    }
    return leftBeat + (scrollLeft - previousScrollLeft) / beatWidth;
}

type PlacedView = { clipId: string; hasContent: boolean; beatWidth: number; width: number };

type ViewToPlace = PlacedView & {
    leftBeat: number;
    shiftBeats: number;
    openingBeat: number;
    contentStartBeat: number;
    contentEndBeat: number;
};

// A change of the content alone leaves the view where it is, so releasing a marker moves nothing on screen.
function placeView(previous: PlacedView | null, next: ViewToPlace): { leftBeat: number; placed: PlacedView } {
    const { clipId, beatWidth, width, contentStartBeat, contentEndBeat } = next;
    const sameClip = previous !== null && previous.clipId === clipId;
    const hadContent = sameClip && previous.hasContent;
    const placed = { clipId, beatWidth, width, hasContent: hadContent || next.hasContent };
    const visibleBeats = width / beatWidth;
    const latestBeat = Math.max(contentStartBeat, contentEndBeat - visibleBeats);
    if (!sameClip || (next.hasContent && !hadContent)) {
        return { leftBeat: Math.max(contentStartBeat, Math.min(next.openingBeat, latestBeat)), placed };
    }

    const keptBeat = Math.max(contentStartBeat, Math.min(next.leftBeat, latestBeat));

    const shownBeat = next.leftBeat - next.shiftBeats;
    const touchesContent = shownBeat < contentEndBeat && shownBeat + visibleBeats >= contentStartBeat;
    const resized = previous.beatWidth !== beatWidth || previous.width !== width;
    if (resized || !touchesContent) {
        return { leftBeat: keptBeat, placed };
    }
    return { leftBeat: next.leftBeat, placed };
}

export const useScrollerSize = (scrollerRef: RefObject<HTMLDivElement | null>): WaveformViewportSize => {
    const [size, setSize] = useState<WaveformViewportSize>({ width: 0, height: 0 });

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

    return size;
};

/** Runs one draw on the next frame, however often it is asked before then. */
const useOneDrawPerFrame = (): ((draw: () => void) => void) => {
    const pendingFrameRef = useRef<number | null>(null);

    useEffect(
        () => () => {
            if (pendingFrameRef.current !== null) {
                cancelAnimationFrame(pendingFrameRef.current);
            }
        },
        []
    );

    return (draw) => {
        if (pendingFrameRef.current !== null) {
            return;
        }
        pendingFrameRef.current = requestAnimationFrame(() => {
            pendingFrameRef.current = null;
            draw();
        });
    };
};

export const useWaveformViewport = (
    options: UseWaveformViewportOptions
): { size: WaveformViewportSize; spacerWidth: number; handleScroll: () => void } => {
    const { clipId, scrollerRef, leftBeatRef, hasContent, contentStartBeat, contentEndBeat } = options;
    const { openingBeat, beatWidth, shiftBeats, paint } = options;
    const size = useScrollerSize(scrollerRef);
    const themeRevision = useThemeRevision();
    const fontRevision = useFontRevision();
    const placedRef = useRef<PlacedView | null>(null);
    const syncedScrollRef = useRef(0);
    const drawOnNextFrame = useOneDrawPerFrame();
    const paintRef = useRef(paint);
    const spacerWidth = Math.max(0, (contentEndBeat - contentStartBeat) * beatWidth);

    useLayoutEffect(() => {
        const scroller = scrollerRef.current;
        if (scroller) {
            const view = placeView(placedRef.current, {
                clipId,
                hasContent,
                beatWidth,
                width: scroller.clientWidth,
                leftBeat: leftBeatRef.current,
                shiftBeats,
                openingBeat,
                contentStartBeat,
                contentEndBeat,
            });
            placedRef.current = view.placed;
            leftBeatRef.current = view.leftBeat;
            scroller.scrollLeft = (view.leftBeat - contentStartBeat) * beatWidth;
            syncedScrollRef.current = scroller.scrollLeft;
        }
    }, [
        clipId,
        hasContent,
        openingBeat,
        contentStartBeat,
        contentEndBeat,
        beatWidth,
        shiftBeats,
        size,
        scrollerRef,
        leftBeatRef,
    ]);

    useLayoutEffect(() => {
        paintRef.current = paint;
        const scroller = scrollerRef.current;
        if (scroller) {
            paint({ width: scroller.clientWidth, height: scroller.clientHeight, leftBeat: leftBeatRef.current });
        }
    }, [paint, size, themeRevision, fontRevision, scrollerRef, leftBeatRef]);

    const handleScroll = (): void => {
        const scroller = scrollerRef.current;
        if (!scroller || scroller.scrollLeft === syncedScrollRef.current) {
            return;
        }
        leftBeatRef.current = scrolledLeftBeat({
            leftBeat: leftBeatRef.current,
            scrollLeft: scroller.scrollLeft,
            previousScrollLeft: syncedScrollRef.current,
            maxScrollLeft: spacerWidth - scroller.clientWidth,
            contentStartBeat,
            beatWidth,
        });
        syncedScrollRef.current = scroller.scrollLeft;
        drawOnNextFrame(() =>
            paintRef.current({
                width: scroller.clientWidth,
                height: scroller.clientHeight,
                leftBeat: leftBeatRef.current,
            })
        );
    };

    return { size, spacerWidth, handleScroll };
};
