export type TimelineSpan = {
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
