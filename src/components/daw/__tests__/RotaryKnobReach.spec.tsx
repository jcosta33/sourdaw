import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { contrastRatio, readThemeToken, THEMES } from '../../../styles/testing/themeTokens';
import { DeviceKnob } from '../DeviceKnob';
import { RotaryKnob, type RotaryKnobProps } from '../RotaryKnob';

const arcOf = (container: HTMLElement): HTMLElement | null => container.querySelector('[data-knob-reach]');

/** The degrees of the sweep between which the arc is painted, read from its gradient. */
function litSpan(container: HTMLElement): number[] {
    const paint = arcOf(container)?.style.background ?? '';
    const stops = [...paint.matchAll(/var\(--[\w-]+\) ([\d.]+)deg/gu)];

    return stops.map((stop) => Math.round(Number(stop[1]) * 100) / 100);
}

function renderKnob(props: Partial<RotaryKnobProps>) {
    return render(<RotaryKnob aria-label="Drive" value={50} onChange={vi.fn()} {...props} />);
}

describe('RotaryKnob reach arc', () => {
    it('runs over the part of the 270 degree sweep between the two values', () => {
        const { container } = renderKnob({ reach: { from: 20, to: 80 } });

        expect(litSpan(container)).toEqual([54, 216]);
    });

    it('covers the same span when the first value is the higher one', () => {
        const { container } = renderKnob({ reach: { from: 80, to: 20 } });

        expect(litSpan(container)).toEqual([54, 216]);
    });

    it('places values by the logarithmic law on a knob that reads that way', () => {
        const { container } = renderKnob({
            value: 200,
            min: 20,
            max: 20_000,
            scale: 'log',
            reach: { from: 200, to: 2000 },
        });

        expect(litSpan(container)).toEqual([90, 180]);
    });

    it('places values from the start of the sweep on a bipolar knob', () => {
        const { container } = renderKnob({ value: 0, min: -1, max: 1, bipolar: true, reach: { from: -0.5, to: 0.5 } });

        expect(litSpan(container)).toEqual([67.5, 202.5]);
    });

    it('holds values outside the range to the ends of the sweep', () => {
        const { container } = renderKnob({ reach: { from: -40, to: 400 } });

        expect(litSpan(container)).toEqual([0, 270]);
    });

    it.each([
        ['the two values are one', { from: 40, to: 40 }],
        ['both values are below the range', { from: -20, to: -1 }],
    ])('draws no arc when %s', (_, reach) => {
        const { container } = renderKnob({ reach });

        expect(arcOf(container)).toBeNull();
    });

    it('draws no arc when it is given no reach', () => {
        const { container } = renderKnob({});

        expect(arcOf(container)).toBeNull();
    });

    it('stays out of the accessibility tree and takes no pointer events', () => {
        const { container } = renderKnob({ reach: { from: 20, to: 80 } });

        expect(arcOf(container)).toHaveAttribute('aria-hidden', 'true');
        expect(arcOf(container)).toHaveClass('pointer-events-none', 'absolute');
        expect(screen.getByRole('slider', { name: 'Drive' })).toHaveAttribute('aria-valuenow', '50');
    });

    it('sits inside the dial, so that a dimmed knob fades it with the dial', () => {
        const { container } = renderKnob({ dimmed: true, reach: { from: 20, to: 80 } });

        expect(arcOf(container)?.parentElement).toHaveClass('opacity-45');
    });

    it('leaves the modulation halo as it is drawn without a reach', () => {
        const modulations = [{ id: 'lfo', amount: 0.25, color: 'var(--color-accent-mint)' }];
        const haloOf = (props: Partial<RotaryKnobProps>): string | null | undefined => {
            const view = renderKnob({ modulations, ...props });
            const halo = view.container.querySelector('[data-modulation-halo="lfo"]');
            const drawn = halo?.getAttribute('style');
            view.unmount();
            return drawn;
        };

        expect(haloOf({ reach: { from: 20, to: 80 } })).toBe(haloOf({}));
        expect(haloOf({})).toContain('conic-gradient');
    });

    it('reaches the dial through a device panel knob', () => {
        const { container } = render(
            <DeviceKnob
                size="panel-sm"
                name="Level"
                valueText="50%"
                value={50}
                onChange={vi.fn()}
                reach={{ from: 20, to: 80 }}
            />
        );

        expect(litSpan(container)).toEqual([54, 216]);
    });

    it.each(THEMES)('keeps the arc at 3 to 1 against both ends of the panel plate in the %s theme', (theme) => {
        const { container } = renderKnob({ reach: { from: 20, to: 80 } });
        const token = /var\((--[\w-]+)\)/u.exec(arcOf(container)?.style.background ?? '')?.[1] ?? '';
        expect(token).toBe('--color-accent-lavender');
        const arc = readThemeToken(theme, token);

        for (const ground of ['--surface-plate-top', '--surface-base']) {
            expect(contrastRatio(arc, readThemeToken(theme, ground))).toBeGreaterThanOrEqual(3);
        }
    });
});
