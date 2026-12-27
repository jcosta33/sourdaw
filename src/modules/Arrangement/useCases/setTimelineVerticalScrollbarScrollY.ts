import { setScrollY } from '../stores/timelineViewStore';

/** The offset the timeline's vertical scrollbar asks for, held to the range the rows scroll. */
export function setTimelineVerticalScrollbarScrollY({ scrollY }: { scrollY: number }): void {
    setScrollY(scrollY);
}
