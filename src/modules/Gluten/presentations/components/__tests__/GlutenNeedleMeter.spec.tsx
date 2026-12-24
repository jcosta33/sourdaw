import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { dampedReduction, needleTransform } from '../../helpers/glutenMeterScale';
import { GlutenNeedleMeter } from '../GlutenNeedleMeter';

const FRAME_MS = 1000 / 60;

let frames: FrameRequestCallback[] = [];
let now = 0;

/** Run the frames now waiting, one display frame later. */
function nextFrame(): void {
    now += FRAME_MS;
    const due = frames;
    frames = [];
    for (const frame of due) {
        frame(now);
    }
}

function preferReducedMotion(reduced: boolean): void {
    vi.mocked(window.matchMedia).mockImplementation((query) => ({
        matches: reduced && query === '(prefers-reduced-motion: reduce)',
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
    }));
}

function needle(container: HTMLElement): string | null | undefined {
    return container.querySelector('[data-slot="meter-needle"]')?.getAttribute('transform');
}

describe('GlutenNeedleMeter', () => {
    beforeEach(() => {
        frames = [];
        now = 0;
        preferReducedMotion(false);
        vi.spyOn(performance, 'now').mockImplementation(() => now);
        vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => frames.push(frame));
        vi.stubGlobal('cancelAnimationFrame', () => {
            frames = [];
        });
    });

    afterEach(() => {
        preferReducedMotion(false);
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('announces the reduction to one decimal under its own name', () => {
        render(<GlutenNeedleMeter grDb={-4.234567} label="Bus A gain reduction" />);

        const meter = screen.getByRole('meter', { name: 'Bus A gain reduction' });
        expect(meter).toHaveAttribute('aria-valuemin', '-60');
        expect(meter).toHaveAttribute('aria-valuemax', '0');
        expect(meter).toHaveAttribute('aria-valuenow', '-4.2');
        expect(meter).toHaveAttribute('aria-valuetext', '-4.2 dB of gain reduction');
    });

    it('announces reduction beyond the scale in full while the needle stays on the last mark', () => {
        preferReducedMotion(true);
        const { container } = render(<GlutenNeedleMeter grDb={-26} label="Meter" />);

        expect(screen.getByRole('meter')).toHaveAttribute('aria-valuetext', '-26.0 dB of gain reduction');
        expect(needle(container)).toBe(needleTransform(20));
    });

    it('swings towards a reading over several frames and settles on it', () => {
        const { container } = render(<GlutenNeedleMeter grDb={-10} label="Meter" />);
        expect(needle(container)).toBe(needleTransform(0));

        nextFrame();
        expect(needle(container)).toBe(needleTransform(2.8));

        for (let frame = 0; frame < 60; frame += 1) {
            nextFrame();
        }
        expect(needle(container)).toBe(needleTransform(10));
        expect(frames).toHaveLength(0);
    });

    it('keeps swinging when readings arrive faster than frames', () => {
        const { container, rerender } = render(<GlutenNeedleMeter grDb={-10} label="Meter" />);

        now += FRAME_MS / 2;
        rerender(<GlutenNeedleMeter grDb={-10.1} label="Meter" />);
        rerender(<GlutenNeedleMeter grDb={-10} label="Meter" />);
        now -= FRAME_MS / 2;
        nextFrame();

        expect(needle(container)).toBe(needleTransform(2.8));
    });

    it('swings back to 0 dB when the signal stops', () => {
        const { container, rerender } = render(<GlutenNeedleMeter grDb={-10} label="Meter" />);
        for (let frame = 0; frame < 60; frame += 1) {
            nextFrame();
        }

        rerender(<GlutenNeedleMeter grDb={0} label="Meter" />);
        for (let frame = 0; frame < 60; frame += 1) {
            nextFrame();
        }

        expect(needle(container)).toBe(needleTransform(0));
    });

    it('goes straight to the reading under reduced motion', () => {
        preferReducedMotion(true);
        const { container } = render(<GlutenNeedleMeter grDb={-10} label="Meter" />);

        expect(needle(container)).toBe(needleTransform(10));
        expect(frames).toHaveLength(0);
    });

    it.each([Number.NaN, Number.NEGATIVE_INFINITY])('reads %s as 0 dB and moves again afterwards', (broken) => {
        preferReducedMotion(false);
        const { container, rerender } = render(<GlutenNeedleMeter grDb={-10} label="Meter" />);
        nextFrame();

        rerender(<GlutenNeedleMeter grDb={broken} label="Meter" />);
        for (let frame = 0; frame < 60; frame += 1) {
            nextFrame();
        }
        expect(screen.getByRole('meter')).toHaveAttribute('aria-valuenow', '0');
        expect(needle(container)).toBe(needleTransform(0));

        rerender(<GlutenNeedleMeter grDb={-5} label="Meter" />);
        for (let frame = 0; frame < 60; frame += 1) {
            nextFrame();
        }
        expect(needle(container)).toBe(needleTransform(5));
    });

    it('asks for no more frames once it is taken off the page', () => {
        const { unmount } = render(<GlutenNeedleMeter grDb={-10} label="Meter" />);
        nextFrame();
        expect(frames).toHaveLength(1);

        unmount();

        expect(frames).toHaveLength(0);
    });

    it('stands on the value at once when reduced motion is asked for mid-swing', () => {
        const { container, rerender } = render(<GlutenNeedleMeter grDb={-10} label="Meter" />);
        nextFrame();

        preferReducedMotion(true);
        rerender(<GlutenNeedleMeter grDb={-12} label="Meter" />);

        expect(needle(container)).toBe(needleTransform(12));
        expect(frames).toHaveLength(0);
    });

    it('sets its name against the screen’s own corner, outside the scale that is centred', () => {
        render(<GlutenNeedleMeter grDb={0} label="Meter" />);

        const name = screen.getByText('Reduction, dB');
        expect(name).toHaveAttribute('x', '12');
        expect(name).toHaveAttribute('y', '115');
        expect(name.closest('svg')).not.toHaveAttribute('viewBox');
        expect(screen.getByText('20').closest('svg')).toHaveAttribute('viewBox', '0 0 224 126');
    });

    it('covers the same ground in the same time at any frame rate', () => {
        const halfFrames = dampedReduction(dampedReduction(0, 10, FRAME_MS / 2), 10, FRAME_MS / 2);

        expect(halfFrames).toBeCloseTo(dampedReduction(0, 10, FRAME_MS), 10);
        expect(halfFrames).toBeCloseTo(2.8, 10);
    });
});
