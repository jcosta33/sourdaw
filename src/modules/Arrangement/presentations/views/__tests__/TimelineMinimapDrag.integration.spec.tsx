import { act, cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { timelineViewStore } from '../../../stores/timelineViewStore';
import { trackStore } from '../../../stores/trackStore';
import { TimelineMinimap } from '../TimelineMinimap';

const POINTER = { pointerId: 1, isPrimary: true, button: 0, buttons: 1 };

describe('TimelineMinimap pointer drags', () => {
    beforeEach(() => {
        trackStore.set({ tracks: [], selectedTrackId: null });
        timelineViewStore.set({ scrollX: 0, scrollY: 0, pixelsPerBeat: 10, autoScrollEnabled: true });
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, 40));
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
});
