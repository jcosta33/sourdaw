import { type ReactElement, type RefObject } from 'react';

import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type LaneCanvasTarget } from '../../renderers/notePropertyLane/laneCanvas';
import { useLaneCanvas } from '../useLaneCanvas';

type HostProps = {
    scrollRef: RefObject<HTMLElement | null>;
    paint: (target: LaneCanvasTarget) => void;
    hasContainer?: boolean;
};

function LaneHost({ scrollRef, paint, hasContainer = true }: HostProps): ReactElement | null {
    const { canvasRef, containerRef, height, width } = useLaneCanvas(scrollRef, paint, hasContainer);
    if (!hasContainer) {
        return null;
    }
    return (
        <div ref={containerRef} data-testid="lane" data-size={`${width}x${height}`}>
            <canvas ref={canvasRef} />
        </div>
    );
}

describe('useLaneCanvas', () => {
    let size = { width: 800, height: 100 };
    let resize = (): void => undefined;
    const scroller = document.createElement('div');
    Object.defineProperty(scroller, 'clientWidth', { value: 200 });
    const scrollRef = { current: scroller };

    beforeEach(() => {
        size = { width: 800, height: 100 };
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
            () => new DOMRect(0, 0, size.width, size.height)
        );
        vi.stubGlobal(
            'ResizeObserver',
            class {
                constructor(callback: ResizeObserverCallback) {
                    resize = () => callback([], this);
                }
                observe = vi.fn();
                unobserve = vi.fn();
                disconnect = vi.fn();
            }
        );
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('measures and paints a lane whose container arrives after the lane did', () => {
        const paint = vi.fn();
        const view = render(<LaneHost scrollRef={scrollRef} paint={paint} hasContainer={false} />);
        expect(paint).not.toHaveBeenCalled();

        view.rerender(<LaneHost scrollRef={scrollRef} paint={paint} />);

        expect(screen.getByTestId('lane').dataset.size).toBe('800x100');
        expect(paint).toHaveBeenCalledTimes(1);
    });

    it('does not paint again for a render that leaves the picture as it was', () => {
        const paint = vi.fn();
        const view = render(<LaneHost scrollRef={scrollRef} paint={paint} />);

        view.rerender(<LaneHost scrollRef={scrollRef} paint={paint} />);

        expect(paint).toHaveBeenCalledTimes(1);
    });

    it('takes a new width of the lane alone without painting', () => {
        const paint = vi.fn();
        render(<LaneHost scrollRef={scrollRef} paint={paint} />);

        size = { width: 1600, height: 100 };
        act(() => resize());

        expect(screen.getByTestId('lane').dataset.size).toBe('1600x100');
        expect(paint).toHaveBeenCalledTimes(1);
    });

    it('paints again when the height of the lane changes', () => {
        const paint = vi.fn();
        render(<LaneHost scrollRef={scrollRef} paint={paint} />);

        size = { width: 800, height: 140 };
        act(() => resize());

        expect(paint).toHaveBeenCalledTimes(2);
    });
});
