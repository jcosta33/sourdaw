import { setScrollX } from '../stores/timelineViewStore';

import { isTimelineSpanInView, type TimelineSpan } from './isTimelineSpanInView';

/** Room left beside a span scrolled into view. */
const REVEAL_MARGIN_PX = 24;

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
