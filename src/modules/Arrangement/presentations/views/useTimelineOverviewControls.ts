/**
 * The overview strip's pointer drag and keys: while the overview is shown, the only controls that
 * scroll the song sideways. Every step reads the stores, so a zoom, a longer song or a resize that
 * arrives mid-drag counts at once.
 */

import {
    type KeyboardEvent,
    type MouseEvent,
    type PointerEvent,
    type RefObject,
    useEffect,
    useRef,
    useState,
} from 'react';

import { transportStore } from '#/modules/Transport/stores';
import { isPlainEscapePress } from '#/utils/UI/activeDragGesture';

import { timelineViewStore } from '../../stores/timelineViewStore';
import { trackStore } from '../../stores/trackStore';
import { setTimelineMinimapAutoScroll } from '../../useCases/setTimelineMinimapAutoScroll';
import { setTimelineMinimapScrollX } from '../../useCases/setTimelineMinimapScrollX';
import { registerTimelineGestureCanceler } from '../../useCases/timelineInteractions/registerTimelineGestureCanceler';

import {
    getTimelineOverviewFrame,
    getTimelineOverviewJumpLeft,
    getTimelineOverviewScrollX,
    getTrackOverviewScale,
} from './timelineOverviewGeometry';
import { getTimelineVisibleSpanPx } from './timelineVisibleSpan';

const ARROW_STEP_BEATS = 4;

type StripDrag = {
    pointerId: number;
    /** Where the frame is held, from its left edge. */
    offset: number;
    detach: () => void;
};

function readView() {
    const view = timelineViewStore.value;
    const pixelsPerBeat = view?.pixelsPerBeat ?? 0;
    return {
        tracks: trackStore.value?.tracks ?? [],
        scrollX: view?.scrollX ?? 0,
        viewportWidth: view?.viewportWidth ?? 0,
        pixelsPerBeat: pixelsPerBeat > 0 && Number.isFinite(pixelsPerBeat) ? pixelsPerBeat : 12,
    };
}

/** Measured on each use, so a resize during a drag is computed against current geometry. */
function measureStrip(strip: Element) {
    const rect = strip.getBoundingClientRect();
    const { tracks, scrollX, viewportWidth, pixelsPerBeat } = readView();
    const scale = getTrackOverviewScale(tracks, { stripWidth: rect.width, viewportWidth, pixelsPerBeat });
    return { left: rect.left, scale, scrollX };
}

function stopFollowingPlayback(): void {
    if (transportStore.value?.isPlaying) {
        setTimelineMinimapAutoScroll(false);
    }
}

function readKeyTarget(key: string): number | null {
    const { tracks, scrollX, viewportWidth, pixelsPerBeat } = readView();
    const pagePx = getTimelineVisibleSpanPx(viewportWidth, pixelsPerBeat);

    switch (key) {
        case 'ArrowLeft':
        case 'ArrowDown':
            return scrollX - pixelsPerBeat * ARROW_STEP_BEATS;
        case 'ArrowRight':
        case 'ArrowUp':
            return scrollX + pixelsPerBeat * ARROW_STEP_BEATS;
        case 'PageUp':
            return scrollX - pagePx;
        case 'PageDown':
            return scrollX + pagePx;
        case 'Home':
            return 0;
        case 'End':
            return getTrackOverviewScale(tracks, { stripWidth: 0, viewportWidth, pixelsPerBeat }).maxScrollX;
        default:
            return null;
    }
}

/** Keys can arrive faster than React re-renders (held auto-repeat), so each step starts from the store. */
function handleKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    // A modified key belongs to the window shortcut layer.
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
        return;
    }
    const target = readKeyTarget(event.key);
    if (target === null) {
        return;
    }

    event.preventDefault();
    event.stopPropagation();
    stopFollowingPlayback();
    setTimelineMinimapScrollX(target);
}

/** Everything outside the strip that ends a drag. Returns the way to stop listening. */
function watchForAbandonment(end: () => void): () => void {
    const handleVisibilityChange = (): void => {
        if (document.visibilityState === 'hidden') {
            end();
        }
    };
    // Heard before anything else, so that the Escape that ends a drag closes nothing besides.
    const handleEscape = (event: globalThis.KeyboardEvent): void => {
        if (!isPlainEscapePress(event) || event.isComposing) {
            return;
        }
        event.preventDefault();
        event.stopImmediatePropagation();
        end();
    };
    // The open virtual keyboard takes Escape before this hook can and cancels through here.
    const unregister = registerTimelineGestureCanceler(() => {
        end();
        return true;
    });
    window.addEventListener('keydown', handleEscape, true);
    window.addEventListener('blur', end);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
        unregister();
        window.removeEventListener('keydown', handleEscape, true);
        window.removeEventListener('blur', end);
        document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
}

export function useTimelineOverviewControls(stripRef: RefObject<HTMLDivElement | null>) {
    const dragRef = useRef<StripDrag | null>(null);
    /** A drag holds the frame bright after the pointer has left the strip. */
    const [isDragging, setIsDragging] = useState(false);

    useEffect(() => () => dragRef.current?.detach(), []);

    const end = (): void => {
        const drag = dragRef.current;
        if (!drag) {
            return;
        }
        dragRef.current = null;
        drag.detach();
        setIsDragging(false);
        const strip = stripRef.current;
        if (strip?.hasPointerCapture(drag.pointerId)) {
            strip.releasePointerCapture(drag.pointerId);
        }
    };

    const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
        if (event.button !== 0 || !event.isPrimary || dragRef.current) {
            return;
        }
        stopFollowingPlayback();

        const strip = measureStrip(event.currentTarget);
        const clickX = event.clientX - strip.left;
        const frame = getTimelineOverviewFrame(strip.scale, strip.scrollX);

        // Inside the frame the drag keeps hold of the clicked point. Outside it, the frame jumps
        // to centre there, and the drag holds it from where it really landed.
        let frameLeft = frame.left;
        if (clickX < frame.left || clickX > frame.left + frame.width) {
            frameLeft = getTimelineOverviewJumpLeft(strip.scale, clickX);
            setTimelineMinimapScrollX(getTimelineOverviewScrollX(strip.scale, frameLeft));
        }

        event.currentTarget.setPointerCapture(event.pointerId);
        dragRef.current = { pointerId: event.pointerId, offset: clickX - frameLeft, detach: watchForAbandonment(end) };
        setIsDragging(true);
    };

    // Prevented here and not on pointerdown, which would also suppress the mouse down that closes open menus.
    const onMouseDown = (event: MouseEvent<HTMLDivElement>): void => {
        if (event.button === 0) {
            event.preventDefault();
        }
    };

    const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
        const drag = dragRef.current;
        if (!drag || event.pointerId !== drag.pointerId) {
            return;
        }
        // A button let go while another is held sends no pointerup.
        if ((event.buttons & 1) === 0) {
            end();
            return;
        }
        const { left, scale } = measureStrip(event.currentTarget);
        setTimelineMinimapScrollX(getTimelineOverviewScrollX(scale, event.clientX - left - drag.offset));
    };

    const onPointerEnd = (event: PointerEvent<HTMLDivElement>): void => {
        if (event.pointerId === dragRef.current?.pointerId) {
            end();
        }
    };

    // A finger's implicit capture on the canvas inside is taken over by the strip, and its loss bubbles here.
    const onLostPointerCapture = (event: PointerEvent<HTMLDivElement>): void => {
        if (event.target === event.currentTarget) {
            onPointerEnd(event);
        }
    };

    return {
        isDragging,
        stripHandlers: {
            onPointerDown,
            onMouseDown,
            onPointerMove,
            onPointerUp: onPointerEnd,
            onPointerCancel: onPointerEnd,
            onLostPointerCapture,
            onKeyDown: handleKeyDown,
        },
    };
}
