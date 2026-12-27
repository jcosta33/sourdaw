import { type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react';

import { setTimelineHorizontalScrollbarScrollX } from '#/modules/Arrangement/useCases';

import { getKeyboardScrollTarget } from '../timelineScrollbarKeyboard';

type TimelineScrollbarDragInput = {
    scrollX: number;
    maxScrollX: number;
    trackWidth: number;
};

type TimelineScrollbarKeyInput = {
    scrollX: number;
    maxScrollX: number;
    pixelsPerBeat: number;
    viewportWidth: number;
};

export const beginTimelineScrollbarDrag = (
    event: ReactMouseEvent<HTMLDivElement>,
    input: TimelineScrollbarDragInput
): void => {
    const { scrollX, maxScrollX, trackWidth } = input;
    event.preventDefault();
    const startClientX = event.clientX;
    const startScrollX = scrollX;
    let pendingScrollX: number | null = null;
    let rafId: number | null = null;

    const flush = (): void => {
        rafId = null;
        if (pendingScrollX !== null) {
            setTimelineHorizontalScrollbarScrollX({ scrollX: pendingScrollX, maxScrollX });
            pendingScrollX = null;
        }
    };

    const onMouseMove = (ev: MouseEvent): void => {
        const delta = ev.clientX - startClientX;
        const scrollDelta = trackWidth > 0 ? (delta / trackWidth) * maxScrollX : 0;
        pendingScrollX = startScrollX + scrollDelta;
        if (rafId === null) {
            rafId = requestAnimationFrame(flush);
        }
    };

    const onMouseUp = (): void => {
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', onMouseUp);
        if (rafId !== null) {
            cancelAnimationFrame(rafId);
            rafId = null;
        }
        if (pendingScrollX !== null) {
            setTimelineHorizontalScrollbarScrollX({ scrollX: pendingScrollX, maxScrollX });
            pendingScrollX = null;
        }
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
};

export const handleTimelineScrollbarKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
    input: TimelineScrollbarKeyInput
): void => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
        return;
    }
    const target = getKeyboardScrollTarget(event.key, input);
    if (target === null) {
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    setTimelineHorizontalScrollbarScrollX({ scrollX: target, maxScrollX: input.maxScrollX });
};
