import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { glutenMeterStore, updateGlutenMeters } from '../../../stores/glutenStore';
import { GlutenLevelHistory } from '../GlutenLevelHistory';

const DEVICE_ID = 'history-layout-device';
const NAME = 'Level before and after, with reduction below';

let frames: FrameRequestCallback[] = [];

/** The drawing that holds a part, as its own element. */
function drawingOf(container: HTMLElement, part: 'before' | 'after' | 'reduction-line'): SVGSVGElement {
    const svg = container.querySelector(`[data-slot="history-${part}"]`)?.closest('svg');
    if (!svg) {
        throw new Error(`Expected a drawing round ${part}`);
    }
    return svg;
}

/** The top and bottom of what a drawing shows, in the units of its paths. */
function shown(svg: SVGSVGElement): { top: number; bottom: number } {
    const [, top = Number.NaN, , height = Number.NaN] = (svg.getAttribute('viewBox') ?? '').split(' ').map(Number);
    return { top, bottom: top + height };
}

describe('the level history under its labels', () => {
    beforeEach(() => {
        frames = [];
        glutenMeterStore.set({});
        vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => frames.push(frame));
        vi.stubGlobal('cancelAnimationFrame', () => {});
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('keeps 24px free above the waves, which end at the divider', () => {
        const { container } = render(<GlutenLevelHistory deviceId={DEVICE_ID} />);

        const waves = drawingOf(container, 'before');
        const reduction = drawingOf(container, 'reduction-line');

        expect(drawingOf(container, 'after')).toBe(waves);
        expect(reduction).not.toBe(waves);
        // The divider stands at 138 of 200 units, so at 69% of any height.
        expect(waves).toHaveClass('top-6', 'h-[calc(69%-24px)]');
        expect(reduction).toHaveClass('top-[69%]', 'h-[31%]');
        expect(shown(reduction)).toEqual({ top: 138, bottom: 200 });
        const picture = screen.getByRole('img', { name: NAME });
        expect(picture).toContainElement(waves);
        expect(picture).toContainElement(reduction);
    });

    it('leaves room above and below the loudest wave', () => {
        const { container } = render(<GlutenLevelHistory deviceId={DEVICE_ID} />);

        act(() => updateGlutenMeters(DEVICE_ID, { inputDb: 24, outputDb: 24, grDb: 0 }));
        // Only the frame already asked for: each one asks for the next while the wave is on screen.
        const [drawNext] = frames;
        act(() => drawNext?.(performance.now()));

        const path = container.querySelector('[data-slot="history-before"]')?.getAttribute('d') ?? '';
        const heights = Array.from(path.matchAll(/[ML][-\d.]+ ([-\d.]+)/gu), (match) => Number(match[1]));
        const { top, bottom } = shown(drawingOf(container, 'before'));
        expect(heights.length).toBeGreaterThan(0);
        expect(Math.min(...heights)).toBeGreaterThan(top);
        expect(Math.max(...heights)).toBeLessThan(bottom);
    });
});
