import { fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { SpectralBinEditor } from '../SpectralBinEditor';

/** The screen that takes the pointer, given a size. */
function mockScreen(width: number, height: number): HTMLElement {
    const element = screen.getByRole('img', { name: 'Spectral gate bins' }).parentElement;
    if (!element) {
        throw new TypeError('expected the drawing to stand on a screen');
    }
    element.getBoundingClientRect = () => new DOMRect(0, 0, width, height);
    return element;
}

describe('SpectralBinEditor', () => {
    it('draws a bar for every bin and the frequency labels under a heading', () => {
        render(
            <SpectralBinEditor
                numBins={8}
                binValues={Array.from({ length: 8 }, () => 0.5)}
                onBinValuesChange={vi.fn()}
            />
        );

        const group = screen.getByRole('group', { name: 'Spectral gate' });
        expect(group.querySelectorAll('[data-slot="bin-bar"]')).toHaveLength(8);
        const labels = Array.from(group.querySelectorAll('text'), (label) => label.textContent);
        expect(labels).toEqual(['100', '500', '1k', '5k', '10k']);
    });

    it('re-syncs internal state when the controlled binValues prop changes', () => {
        const onBinValuesChange = vi.fn();
        const { rerender } = render(
            <SpectralBinEditor
                numBins={8}
                binValues={Array.from({ length: 8 }, () => 0.1)}
                onBinValuesChange={onBinValuesChange}
            />
        );
        rerender(
            <SpectralBinEditor
                numBins={8}
                binValues={Array.from({ length: 8 }, () => 0.9)}
                onBinValuesChange={onBinValuesChange}
            />
        );
        const surface = mockScreen(100, 64);
        fireEvent.pointerDown(surface, { clientX: 1, clientY: 0, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });
        const committed = onBinValuesChange.mock.calls.at(-1)![0] as number[];
        expect(committed[7]).toBeCloseTo(0.9, 5);
    });

    it('does not clobber an in-progress edit when the parent re-renders with a new but content-equal binValues array', () => {
        const onBinValuesChange = vi.fn();
        const { rerender } = render(
            <SpectralBinEditor numBins={8} binValues={[]} onBinValuesChange={onBinValuesChange} />
        );
        const surface = mockScreen(100, 64);
        fireEvent.pointerDown(surface, { clientX: 1, clientY: 0, pointerId: 1 });
        rerender(<SpectralBinEditor numBins={8} binValues={[]} onBinValuesChange={onBinValuesChange} />);
        fireEvent.pointerUp(surface, { pointerId: 1 });
        const committed = onBinValuesChange.mock.calls.at(-1)![0] as number[];
        expect(committed[0]).toBeCloseTo(1, 2);
    });

    it('clears the drawing state on pointercancel', () => {
        const onBinValuesChange = vi.fn();
        render(
            <SpectralBinEditor
                numBins={8}
                binValues={Array.from({ length: 8 }, () => 0.5)}
                onBinValuesChange={onBinValuesChange}
            />
        );
        const surface = mockScreen(100, 64);
        fireEvent.pointerDown(surface, { clientX: 10, clientY: 10, pointerId: 1 });
        fireEvent.pointerCancel(surface, { pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 50, clientY: 30, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });
        expect(onBinValuesChange).not.toHaveBeenCalled();
    });
});

describe('SpectralBinEditor — painting interaction', () => {
    it('commits painted bin values via onBinValuesChange on pointerUp', () => {
        const onBinValuesChange = vi.fn();
        render(
            <SpectralBinEditor
                numBins={8}
                binValues={Array.from({ length: 8 }, () => 0.5)}
                onBinValuesChange={onBinValuesChange}
            />
        );
        const surface = mockScreen(100, 64);
        // Paint at x=1 (bin 0), y=0 (top → value ≈ 1)
        fireEvent.pointerDown(surface, { clientX: 1, clientY: 0, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });
        expect(onBinValuesChange).toHaveBeenCalledTimes(1);
        const committed = onBinValuesChange.mock.calls[0]?.[0] as number[];
        expect(committed[0]).toBeGreaterThan(0.5);
    });

    it('paints neighboring bins with falloff during a brush stroke', () => {
        const onBinValuesChange = vi.fn();
        render(
            <SpectralBinEditor
                numBins={8}
                binValues={Array.from({ length: 8 }, () => 0.5)}
                onBinValuesChange={onBinValuesChange}
            />
        );
        const surface = mockScreen(100, 64);
        // Paint at x=25 (bin 2), y=0 (value ≈ 1)
        fireEvent.pointerDown(surface, { clientX: 25, clientY: 0, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });
        const committed = onBinValuesChange.mock.calls[0]?.[0] as number[];
        // Bin 2 should be highest (direct hit)
        // Bins 1 and 3 should also increase (falloff neighbors)
        expect(committed[2]).toBeGreaterThan(committed[1]!);
        expect(committed[2]).toBeGreaterThan(committed[3]!);
        // Bins 1 and 3 should be higher than the original 0.5 baseline
        expect(committed[1]).toBeGreaterThan(0.5);
        expect(committed[3]).toBeGreaterThan(0.5);
    });

    it('commits the same values for the same place on a screen of another size', () => {
        const onBinValuesChange = vi.fn();
        render(<SpectralBinEditor numBins={8} binValues={[]} onBinValuesChange={onBinValuesChange} />);
        // A 16px label band stands under the bars, so the bars are 200px high here.
        const surface = mockScreen(600, 216);

        // The middle of the fourth of eight bins, at the top.
        fireEvent.pointerDown(surface, { clientX: 262.5, clientY: 0, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        const committed = onBinValuesChange.mock.calls[0]?.[0] as number[];
        expect(committed.map((value) => Number(value.toFixed(2)))).toEqual([0.5, 0.5, 0.85, 1, 0.85, 0.5, 0.5, 0.5]);
    });

    it.each([
        [0, 100],
        [100, 0],
        [100, 16],
    ])('commits no NaN from a screen %i wide and %i high', (width, height) => {
        const onBinValuesChange = vi.fn();
        render(<SpectralBinEditor numBins={8} binValues={[]} onBinValuesChange={onBinValuesChange} />);
        const surface = mockScreen(width, height);

        fireEvent.pointerDown(surface, { clientX: 0, clientY: 0, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onBinValuesChange).toHaveBeenCalledWith(Array.from({ length: 8 }, () => 0.5));
    });
});
