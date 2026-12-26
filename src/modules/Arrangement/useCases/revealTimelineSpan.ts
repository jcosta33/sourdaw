import { setScrollX } from '../stores/timelineViewStore';

/** Room left beside a span scrolled into view. */
const REVEAL_MARGIN_PX = 24;

type TimelineSpan = {
    startBeat: number;
    endBeat: number;
    pixelsPerBeat: number;
    scrollX: number;
    /** Infinity while the view is unmeasured. */
    viewWidth: number;
};

/** Whether any part of the span shows. */
export function isTimelineSpanInView({ startBeat, endBeat, pixelsPerBeat, scrollX, viewWidth }: TimelineSpan): boolean {
    return endBeat * pixelsPerBeat > scrollX && startBeat * pixelsPerBeat - scrollX < viewWidth;
}

/** Scrolls a span of the header that is out of view into it. */
export function revealTimelineSpan(span: TimelineSpan): void {
    if (isTimelineSpanInView(span)) {
        return;
    }
    const { startBeat, endBeat, pixelsPerBeat, scrollX, viewWidth } = span;
    const startX = startBeat * pixelsPerBeat;
    if (startX < scrollX) {
        setScrollX(startX - REVEAL_MARGIN_PX);
        return;
    }
    const endInViewScroll = endBeat * pixelsPerBeat + REVEAL_MARGIN_PX - viewWidth;
    setScrollX(Math.min(startX - REVEAL_MARGIN_PX, endInViewScroll));
}
