/**
 * The timeline's vertical scrollbar, laid over its right edge. It shows the offset the track list and
 * the canvas share. Only its thumb takes presses, so the canvas keeps the rest of the strip.
 */

import { type ReactElement, type RefObject, useEffect, useRef } from 'react';

import { useStore } from '#/infra/store/useStore';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { automationStore } from '#/modules/Automation/stores';
import { preferencesStore } from '#/modules/Preferences/stores';
import { keepFocusOnPress } from '#/utils/UI/keepFocusOnPress';

import { timelineEditingStore } from '../../stores/timelineEditingStore';
import { getTimelineTrackHeightScale } from '../../stores/timelineTrackHeightPreference';
import { getTimelineMaxScrollY, timelineViewStore } from '../../stores/timelineViewStore';
import { trackStore } from '../../stores/trackStore';
import { handleTimelineWheel } from '../hooks/useTimelineGestures';

import { beginTimelineVScrollbarDrag, handleTimelineVScrollbarKeyDown } from './timelineVScrollbarControls';
import { useItemFocusRecovery } from './useItemFocusRecovery';

const MINIMUM_THUMB_HEIGHT = 40;
/** The bar's one item, as the focus recovery names it. */
const THUMB_ID = 'thumb';

type TimelineVScrollbarThumbProps = {
    controlsId: string;
    canvasRef: RefObject<HTMLCanvasElement | null>;
    scrollY: number;
    maxScrollY: number;
    viewportHeight: number;
    onFocus: () => void;
    onBlur: (event: { target: EventTarget }) => void;
};

const TimelineVScrollbarThumb = ({
    controlsId,
    canvasRef,
    scrollY,
    maxScrollY,
    viewportHeight,
    onFocus,
    onBlur,
}: TimelineVScrollbarThumbProps): ReactElement => {
    const thumbRef = useRef<HTMLDivElement>(null);
    const endDragRef = useRef<(() => void) | null>(null);

    const thumbHeight = Math.max(
        MINIMUM_THUMB_HEIGHT,
        (viewportHeight / (maxScrollY + viewportHeight)) * viewportHeight
    );
    const travel = Math.max(0, viewportHeight - thumbHeight);
    const shownScrollY = Math.min(maxScrollY, Math.max(0, scrollY));

    // Content that comes to fit takes the thumb away, perhaps from under a drag.
    useEffect(() => () => endDragRef.current?.(), []);

    useEffect(() => {
        const thumb = thumbRef.current;
        if (!thumb) {
            return undefined;
        }
        const onWheel = (event: WheelEvent): void => {
            const canvas = canvasRef.current;
            if (canvas) {
                handleTimelineWheel(event, canvas);
            }
        };
        thumb.addEventListener('wheel', onWheel, { passive: false });
        return () => thumb.removeEventListener('wheel', onWheel);
    }, [canvasRef]);

    return (
        <div
            ref={thumbRef}
            role="scrollbar"
            tabIndex={0}
            aria-label="Scroll timeline vertically"
            aria-controls={controlsId}
            aria-orientation="vertical"
            aria-valuemin={0}
            aria-valuemax={Math.round(maxScrollY)}
            aria-valuenow={Math.round(shownScrollY)}
            // The colours `main.css` gives a native bar, in each contrast mode, with an edge in the lanes' ground
            // that keeps the thumb apart from a clip under it. Forced colours drop the ring, so an outline
            // stands for it there. While the canvas before the strip is pressed, the thumb takes no pointer, so
            // that a drag there does not end by leaving the canvas.
            className="pointer-events-auto [.peer:active~*>&]:pointer-events-none absolute inset-x-0.5 cursor-grab touch-none rounded-full border border-bg-well bg-scrollbar-thumb outline-none focus-visible:ring-1 focus-visible:ring-border-focus contrast-more:bg-(--color-foreground) forced-colors:border-[Canvas] forced-colors:bg-[ButtonText] forced-colors:focus-visible:[outline:2px_solid_Highlight]"
            style={{ top: (shownScrollY / maxScrollY) * travel, height: thumbHeight }}
            onMouseDown={keepFocusOnPress}
            onFocus={onFocus}
            onBlur={onBlur}
            onPointerDown={(event) => {
                if (event.button !== 0 || endDragRef.current) {
                    return;
                }
                endDragRef.current = beginTimelineVScrollbarDrag(event, {
                    scrollY: shownScrollY,
                    maxScrollY,
                    travel,
                    onEnd: () => {
                        endDragRef.current = null;
                    },
                });
            }}
            onKeyDown={(event) =>
                handleTimelineVScrollbarKeyDown(event, { scrollY: shownScrollY, maxScrollY, viewportHeight })
            }
        />
    );
};

type TimelineVScrollbarProps = {
    /** The timeline surface the bar scrolls. */
    controlsId: string;
    canvasRef: RefObject<HTMLCanvasElement | null>;
};

export const TimelineVScrollbar = ({ controlsId, canvasRef }: TimelineVScrollbarProps): ReactElement | null => {
    const view = useStoreSelector(timelineViewStore, (state) => state);
    const { tracks } = useStore(trackStore, { tracks: [], selectedTrackId: null });
    const editing = useStoreSelector(timelineEditingStore, (state) => state);
    const automationLanes = useStoreSelector(automationStore, (state) =>
        editing?.automationVisibility === 'overlay' ? state?.lanes : undefined
    );
    const heightMode = useStoreSelector(preferencesStore, (preferences) => preferences?.trackHeight ?? 'normal');

    const viewportHeight = view?.viewportHeight ?? 0;
    // Until a height is measured there is nothing to scroll.
    const maxScrollY =
        viewportHeight > 0
            ? getTimelineMaxScrollY({
                  tracks,
                  automationLanes: automationLanes ?? [],
                  editing,
                  trackHeightScale: getTimelineTrackHeightScale(heightMode),
                  trackHeightPreview: view?.trackHeightPreview,
                  viewportHeight,
              })
            : 0;
    // Rows that come to fit can take the thumb from under the keyboard; the canvas takes the focus then.
    const { ownFocus, releaseFocusOnBlur } = useItemFocusRecovery({
        orderedIds: maxScrollY > 0 ? [THUMB_ID] : [],
        // The one item here has no neighbour to take the focus.
        focusItem: () => undefined,
        focusAfterLast: () => canvasRef.current?.focus({ preventScroll: true }),
    });
    if (maxScrollY <= 0) {
        return null;
    }

    return (
        <div className="pointer-events-none absolute inset-y-0 right-0 w-2.5" data-testid="timeline-vertical-scrollbar">
            <TimelineVScrollbarThumb
                controlsId={controlsId}
                canvasRef={canvasRef}
                scrollY={view?.scrollY ?? 0}
                maxScrollY={maxScrollY}
                viewportHeight={viewportHeight}
                onFocus={() => ownFocus(THUMB_ID)}
                onBlur={releaseFocusOnBlur}
            />
        </div>
    );
};
