import { act, cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { timelineViewStore } from '../../../stores/timelineViewStore';
import { trackStore } from '../../../stores/trackStore';
import { TimelineMinimap } from '../TimelineMinimap';
import { getTrackOverviewScale } from '../timelineOverviewGeometry';

const POINTER = { pointerId: 1, isPrimary: true, button: 0, buttons: 1 };

describe('TimelineMinimap pointer drags', () => {
    beforeEach(() => {
        trackStore.set({ tracks: [], selectedTrackId: null });
        timelineViewStore.set({ scrollX: 0, scrollY: 0, pixelsPerBeat: 10, autoScrollEnabled: true });
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, 40));
        // jsdom has no pointer capture.
        Element.prototype.setPointerCapture = vi.fn();
        Element.prototype.hasPointerCapture = () => false;
    });

    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
    });

    // A menu closes on the mouse down, which a browser sends only while the pointer down keeps its default.
    it('leaves the pointer down its default and prevents that of the mouse down', () => {
        render(<TimelineMinimap />);
        const slider = screen.getByRole('slider');
        const pointerDown = createEvent.pointerDown(slider, { ...POINTER, clientX: 400 });
        const mouseDown = createEvent.mouseDown(slider, { button: 0, clientX: 400 });

        act(() => {
            fireEvent(slider, pointerDown);
            fireEvent(slider, mouseDown);
        });

        expect(pointerDown.defaultPrevented).toBe(false);
        expect(mouseDown.defaultPrevented).toBe(true);
    });

    it('takes a view width that changed during the drag from the next move on', () => {
        const setViewportWidth = (viewportWidth: number): void => {
            timelineViewStore.set({ ...timelineViewStore.value!, viewportWidth });
        };
        /** A pointer far past the strip's end scrolls as far as a view of this width can. */
        const scrollEnd = (viewportWidth: number): number =>
            getTrackOverviewScale([], { stripWidth: 500, viewportWidth, pixelsPerBeat: 10 }).maxScrollX;
        setViewportWidth(600);
        render(<TimelineMinimap />);
        const slider = screen.getByRole('slider');
        act(() => {
            fireEvent.pointerDown(slider, { ...POINTER, clientX: 2 });
        });
        act(() => {
            fireEvent.pointerMove(slider, { ...POINTER, clientX: 1000 });
        });
        expect(timelineViewStore.value?.scrollX).toBe(scrollEnd(600));

        // A narrower view reaches further; the scroll clamp alone would not take it there.
        act(() => setViewportWidth(200));
        act(() => {
            fireEvent.pointerMove(slider, { ...POINTER, clientX: 1000 });
        });

        expect(scrollEnd(200)).toBeGreaterThan(scrollEnd(600));
        expect(timelineViewStore.value?.scrollX).toBe(scrollEnd(200));
    });
});
