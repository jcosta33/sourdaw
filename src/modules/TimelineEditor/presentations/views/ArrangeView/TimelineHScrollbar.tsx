import { type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactElement } from 'react';

import { TimelineChromeSurface, TIMELINE_HORIZONTAL_SCROLLBAR_HEIGHT } from '#/modules/Arrangement/presentations/views';
import { getTimelineHorizontalContentWidth } from '#/modules/Arrangement/useCases';

import { beginTimelineScrollbarDrag, handleTimelineScrollbarKeyDown } from './timelineHScrollbarControls';

type HScrollbarTrack = { clips: { endBeat: number }[] };

type TimelineHScrollbarProps = {
    controlsId: string;
    scrollX: number;
    pixelsPerBeat: number;
    tracks: HScrollbarTrack[];
    viewportWidth: number;
};

export const TimelineHScrollbar = ({
    controlsId,
    scrollX,
    pixelsPerBeat,
    tracks,
    viewportWidth,
}: TimelineHScrollbarProps): ReactElement => {
    const totalContentWidth = getTimelineHorizontalContentWidth(tracks, pixelsPerBeat);
    if (totalContentWidth <= viewportWidth) {
        return (
            <TimelineChromeSurface
                tone="subtle"
                className="select-none"
                style={{ height: TIMELINE_HORIZONTAL_SCROLLBAR_HEIGHT }}
                aria-hidden="true"
                data-testid="timeline-horizontal-scrollbar"
            />
        );
    }

    const maxScrollX = totalContentWidth - viewportWidth;
    const thumbWidth = Math.max(40, (viewportWidth / totalContentWidth) * viewportWidth);
    const trackWidth = viewportWidth - thumbWidth;
    const thumbLeft = Math.min(trackWidth, maxScrollX > 0 ? (scrollX / maxScrollX) * trackWidth : 0);
    const handleMouseDown = (event: ReactMouseEvent<HTMLDivElement>): void => {
        beginTimelineScrollbarDrag(event, { scrollX, maxScrollX, trackWidth });
    };
    const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
        handleTimelineScrollbarKeyDown(event, { scrollX, maxScrollX, pixelsPerBeat, viewportWidth });
    };

    return (
        <TimelineChromeSurface
            tone="subtle"
            className="select-none"
            style={{ height: TIMELINE_HORIZONTAL_SCROLLBAR_HEIGHT }}
            aria-label="Timeline horizontal scrollbar"
            data-testid="timeline-horizontal-scrollbar"
        >
            <div
                role="scrollbar"
                tabIndex={0}
                aria-label="Scroll timeline horizontally"
                aria-controls={controlsId}
                aria-orientation="horizontal"
                aria-valuemin={0}
                aria-valuemax={Math.round(maxScrollX)}
                aria-valuenow={Math.round(Math.min(maxScrollX, Math.max(0, scrollX)))}
                className="daw-scrollbar-thumb absolute rounded-full outline-none focus-visible:ring-1 focus-visible:ring-border-focus/70"
                style={{
                    top: 2,
                    bottom: 2,
                    left: thumbLeft,
                    width: thumbWidth,
                    cursor: 'grab',
                }}
                onMouseDown={handleMouseDown}
                onKeyDown={handleKeyDown}
            />
        </TimelineChromeSurface>
    );
};
