/**
 * The LFO picture: what it hands to the drawing for each shape and rate, and what it says.
 */
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { drawLfoWave } from '../../renderers/drawLfoWave';
import { LfoDisplay } from '../LfoDisplay';

vi.mock('../../renderers/drawLfoWave', () => ({ drawLfoWave: vi.fn() }));

class ResizeObserverStub {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
}

class IntersectionObserverStub {
    constructor(private readonly callback: (entries: { isIntersecting: boolean }[]) => void) {}
    observe(): void {
        this.callback([{ isIntersecting: true }]);
    }
    disconnect(): void {}
}

function nextFrame(): void {
    act(() => {
        vi.advanceTimersByTime(16);
    });
}

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(300);
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(96);
    vi.stubGlobal('ResizeObserver', ResizeObserverStub);
    vi.stubGlobal('IntersectionObserver', IntersectionObserverStub);
    vi.stubGlobal('matchMedia', (query: string) => ({
        media: query,
        matches: false,
        addEventListener: () => {},
        removeEventListener: () => {},
    }));
    vi.mocked(drawLfoWave).mockClear();
});

afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('LfoDisplay', () => {
    it.each([
        [0, 2, 'Sine, 2.0 Hz'],
        [1, 0, 'Triangle, 0.0 Hz'],
        [2, 20, 'Saw, 20.0 Hz'],
        [3, 60, 'Square, 60.0 Hz'],
    ])('draws shape %i at %s Hz and says so', (shape, rate, name) => {
        render(<LfoDisplay shape={shape} rate={rate} />);
        nextFrame();

        expect(vi.mocked(drawLfoWave).mock.calls.at(-1)?.[1]).toEqual({ shape, rate });
        expect(screen.getByRole('img')).toHaveAccessibleName(`LFO wave, ${name}`);
        expect(screen.getByText(name)).toBeInTheDocument();
        expect(screen.getByText('1 s')).toBeInTheDocument();
    });

    it('draws again for a new rate only', () => {
        const view = render(<LfoDisplay shape={0} rate={2} />);
        nextFrame();
        vi.mocked(drawLfoWave).mockClear();

        view.rerender(<LfoDisplay shape={0} rate={2} />);
        nextFrame();
        expect(drawLfoWave).not.toHaveBeenCalled();

        view.rerender(<LfoDisplay shape={0} rate={3} />);
        nextFrame();
        expect(drawLfoWave).toHaveBeenCalledTimes(1);
    });
});
