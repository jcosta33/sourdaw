import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import {
    TIMELINE_MINIMAP_MIN_HEIGHT,
    TIMELINE_MINIMAP_MAX_HEIGHT,
} from '#/utils/TimelineMinimap/timelineMinimapHeight';

import { TimelineMinimapResizeHandle } from '../TimelineMinimapResizeHandle';

function renderHandle(overrides: Record<string, unknown> = {}) {
    const onPreview = vi.fn();
    const onCommit = vi.fn();
    const onCancel = vi.fn();
    render(
        <TimelineMinimapResizeHandle
            height={80}
            persistedHeight={80}
            onPreview={onPreview}
            onCommit={onCommit}
            onCancel={onCancel}
            {...overrides}
        />
    );
    return { onPreview, onCommit, onCancel };
}

beforeEach(() => {
    vi.clearAllMocks();
});

describe('TimelineMinimapResizeHandle — slider structure', () => {
    it('renders with aria-label "Resize timeline minimap"', () => {
        renderHandle();
        expect(screen.getByLabelText('Resize timeline minimap')).toBeInTheDocument();
    });

    it('aria-valuemin is the 18px the strip rests at', () => {
        renderHandle();
        expect(screen.getByLabelText('Resize timeline minimap')).toHaveAttribute('aria-valuemin', '18');
    });

    it('speaks of the height on screen while a stored 28 shows as 18', () => {
        renderHandle({ height: 28 });
        expect(screen.getByLabelText('Resize timeline minimap')).toHaveAttribute('aria-valuenow', '18');
    });

    it('straddles the top edge and draws no line at rest', () => {
        renderHandle();
        const handle = screen.getByLabelText('Resize timeline minimap');

        expect(handle).toHaveClass('-top-0.5', 'h-1');
        expect(handle).not.toHaveClass('bottom-0');
        expect(handle.firstElementChild).toHaveClass('bg-transparent', 'group-hover:bg-ring/60');
    });

    it('aria-valuemax equals TIMELINE_MINIMAP_MAX_HEIGHT', () => {
        renderHandle();
        expect(screen.getByLabelText('Resize timeline minimap')).toHaveAttribute(
            'aria-valuemax',
            String(TIMELINE_MINIMAP_MAX_HEIGHT)
        );
    });

    it('aria-valuenow reflects normalized height', () => {
        renderHandle({ height: 100 });
        expect(screen.getByLabelText('Resize timeline minimap')).toHaveAttribute('aria-valuenow', '100');
    });

    it('clamps non-normal height to valid range in aria-valuenow', () => {
        renderHandle({ height: 9999 });
        const valuenow = Number(screen.getByLabelText('Resize timeline minimap').getAttribute('aria-valuenow'));
        expect(valuenow).toBeLessThanOrEqual(TIMELINE_MINIMAP_MAX_HEIGHT);
    });
});

describe('TimelineMinimapResizeHandle — keyboard ArrowUp', () => {
    it('ArrowUp commits height + 4', () => {
        const { onCommit } = renderHandle({ height: 80 });
        fireEvent.keyDown(screen.getByLabelText('Resize timeline minimap'), { key: 'ArrowUp' });
        expect(onCommit).toHaveBeenCalledWith(84);
    });

    it('Shift+ArrowUp commits height + 1', () => {
        const { onCommit } = renderHandle({ height: 80 });
        fireEvent.keyDown(screen.getByLabelText('Resize timeline minimap'), { key: 'ArrowUp', shiftKey: true });
        expect(onCommit).toHaveBeenCalledWith(81);
    });

    it('ArrowUp clamps to MAX', () => {
        const { onCommit } = renderHandle({ height: TIMELINE_MINIMAP_MAX_HEIGHT - 2 });
        fireEvent.keyDown(screen.getByLabelText('Resize timeline minimap'), { key: 'ArrowUp' });
        expect(onCommit).toHaveBeenCalledWith(TIMELINE_MINIMAP_MAX_HEIGHT);
    });
});

describe('TimelineMinimapResizeHandle — keyboard ArrowDown', () => {
    it('ArrowDown commits height - 4', () => {
        const { onCommit } = renderHandle({ height: 80 });
        fireEvent.keyDown(screen.getByLabelText('Resize timeline minimap'), { key: 'ArrowDown' });
        expect(onCommit).toHaveBeenCalledWith(76);
    });

    it('ArrowDown clamps to MIN', () => {
        const { onCommit } = renderHandle({ height: TIMELINE_MINIMAP_MIN_HEIGHT + 2 });
        fireEvent.keyDown(screen.getByLabelText('Resize timeline minimap'), { key: 'ArrowDown' });
        expect(onCommit).toHaveBeenCalledWith(TIMELINE_MINIMAP_MIN_HEIGHT);
    });
});

describe('TimelineMinimapResizeHandle — keyboard Home/End', () => {
    it('Home commits MIN height', () => {
        const { onCommit } = renderHandle({ height: 80 });
        fireEvent.keyDown(screen.getByLabelText('Resize timeline minimap'), { key: 'Home' });
        expect(onCommit).toHaveBeenCalledWith(TIMELINE_MINIMAP_MIN_HEIGHT);
    });

    it('End commits MAX height', () => {
        const { onCommit } = renderHandle({ height: 80 });
        fireEvent.keyDown(screen.getByLabelText('Resize timeline minimap'), { key: 'End' });
        expect(onCommit).toHaveBeenCalledWith(TIMELINE_MINIMAP_MAX_HEIGHT);
    });
});

describe('TimelineMinimapResizeHandle — pointer drag from the compact strip', () => {
    beforeEach(() => {
        HTMLElement.prototype.setPointerCapture = vi.fn();
        HTMLElement.prototype.releasePointerCapture = vi.fn();
        HTMLElement.prototype.hasPointerCapture = () => true;
    });

    const drag = (height: number, dy: number) => {
        const { onCommit } = renderHandle({ height, persistedHeight: height });
        const handle = screen.getByLabelText('Resize timeline minimap');
        fireEvent.pointerDown(handle, { button: 0, pointerId: 1, isPrimary: true, clientY: 500 });
        fireEvent.pointerUp(handle, { pointerId: 1, clientY: 500 - dy });
        return onCommit;
    };

    it.each([
        // Starting on screen at 18, the edge follows the pointer.
        { from: 28, dy: 20, stored: 38 },
        { from: 28, dy: 11, stored: 29 },
        // Between 18 and 28 the strip rests at 18 and stores 28.
        { from: 28, dy: 10, stored: 28 },
        { from: 28, dy: 0, stored: 28 },
        { from: 40, dy: -30, stored: 28 },
    ])('stores $stored after a $dy px drag up from a stored $from', ({ from, dy, stored }) => {
        expect(drag(from, dy)).toHaveBeenCalledExactlyOnceWith(stored);
    });
});

describe('TimelineMinimapResizeHandle — keyboard no-op', () => {
    it('does not commit when value does not change (already at MIN, ArrowDown)', () => {
        const { onCommit } = renderHandle({ height: TIMELINE_MINIMAP_MIN_HEIGHT });
        fireEvent.keyDown(screen.getByLabelText('Resize timeline minimap'), { key: 'ArrowDown' });
        expect(onCommit).not.toHaveBeenCalled();
    });

    it('ignores non-arrow keys', () => {
        const { onCommit } = renderHandle({ height: 80 });
        fireEvent.keyDown(screen.getByLabelText('Resize timeline minimap'), { key: 'Enter' });
        expect(onCommit).not.toHaveBeenCalled();
    });
});
