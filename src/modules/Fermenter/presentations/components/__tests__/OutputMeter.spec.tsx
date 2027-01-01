import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { setFermenterTelemetry } from '../../../__tests__/telemetryFixture';
import { OutputMeter } from '../OutputMeter';

const DEVICE = 'device-meter';

async function setPeaks(peakL: number, peakR: number): Promise<void> {
    setFermenterTelemetry(DEVICE, peakL, peakR, new Float32Array());
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

/**
 * Independent re-derivation of the OutputMeter DSP math, from the audio spec:
 *  - dB         = v < 0.0001 ? -60 : 20·log10(v)
 *  - percent    = clamp((dB − (−60)) / (6 − (−60)), 0, 1) = clamp((dB + 60)/66, 0, 1)
 *  - bar width  = percent of the track
 *  - colour     = clip above .9, hot above .7, otherwise the shared default
 */
function expectedDb(peak: number): number {
    return peak < 0.0001 ? -60 : 20 * Math.log10(peak);
}

function expectedPercent(peak: number): number {
    return Math.max(0, Math.min(1, (expectedDb(peak) + 60) / 66));
}

function meter(side: 'Left' | 'Right'): HTMLElement {
    return screen.getByRole('meter', { name: `${side} output level` });
}

function fill(side: 'Left' | 'Right'): HTMLElement {
    const bar = meter(side).firstElementChild;
    if (!(bar instanceof HTMLElement)) {
        throw new TypeError(`Expected a fill in the ${side} meter`);
    }
    return bar;
}

function fillPercent(side: 'Left' | 'Right'): number {
    return parseFloat(fill(side).style.width);
}

describe('OutputMeter', () => {
    it('renders a named Left and Right level meter over -60 to 6 dB without letters', () => {
        render(<OutputMeter deviceId={DEVICE} />);

        for (const side of ['Left', 'Right'] as const) {
            expect(meter(side)).toHaveAttribute('aria-valuemin', '-60');
            expect(meter(side)).toHaveAttribute('aria-valuemax', '6');
        }
        expect(screen.queryByText('L')).not.toBeInTheDocument();
        expect(screen.queryByText('R')).not.toBeInTheDocument();
    });

    it('reads an empty bar at -60 dB for a silent channel (peak ≈ 0)', async () => {
        await setPeaks(0, 0);
        render(<OutputMeter deviceId={DEVICE} />);

        expect(meter('Left')).toHaveAttribute('aria-valuenow', '-60');
        expect(fillPercent('Left')).toBe(0);
        expect(fill('Left')).toHaveClass('bg-meter-safe');
    });

    it('maps a mid-level peak to the proportional width, decibel value and hot colour', async () => {
        const peak = 0.5; // dB ≈ −6.02 → hot zone
        await setPeaks(peak, peak);
        render(<OutputMeter deviceId={DEVICE} />);

        expect(fillPercent('Left')).toBeCloseTo(expectedPercent(peak) * 100, 3);
        expect(Number(meter('Left').getAttribute('aria-valuenow'))).toBeCloseTo(expectedDb(peak), 1);
        expect(fill('Left')).toHaveClass('bg-meter-hot');
    });

    it('reflects independent L and R peak levels and colours in their respective bars', async () => {
        await setPeaks(1.0, 0.25);
        render(<OutputMeter deviceId={DEVICE} />);

        expect(fillPercent('Left')).toBeCloseTo(expectedPercent(1.0) * 100, 3);
        expect(fillPercent('Right')).toBeCloseTo(expectedPercent(0.25) * 100, 3);
        expect(fill('Left')).toHaveClass('bg-meter-clip');
        expect(fill('Right')).toHaveClass('bg-meter-hot');
    });

    // Hot starts above .7 of -60..6 dB (-13.8 dB, peak 0.2042), clip above .9 (-0.6 dB, peak 0.9333).
    it.each([
        { peak: 0.203, colour: 'bg-meter-safe' },
        { peak: 0.206, colour: 'bg-meter-hot' },
        { peak: 0.93, colour: 'bg-meter-hot' },
        { peak: 0.937, colour: 'bg-meter-clip' },
    ])('draws a peak of $peak in $colour, just to its side of a threshold', async ({ peak, colour }) => {
        await setPeaks(peak, peak);
        render(<OutputMeter deviceId={DEVICE} />);

        expect(fill('Left')).toHaveClass(colour);
    });

    it('lists the Left meter before the Right one', () => {
        render(<OutputMeter deviceId={DEVICE} />);

        expect(screen.getAllByRole('meter').map((element) => element.getAttribute('aria-label'))).toEqual([
            'Left output level',
            'Right output level',
        ]);
    });

    it('speaks each level with one decimal and its unit', async () => {
        await setPeaks(0.25, 1.0);
        render(<OutputMeter deviceId={DEVICE} />);

        expect(meter('Left')).toHaveAttribute('aria-valuetext', '-12.0 dB');
        expect(meter('Right')).toHaveAttribute('aria-valuetext', '0.0 dB');
    });

    it('says Silent at and below the bottom of the range', async () => {
        // 0.001 is exactly -60 dB; 0.00001 is below it.
        await setPeaks(0.001, 0.00001);
        render(<OutputMeter deviceId={DEVICE} />);

        expect(meter('Left')).toHaveAttribute('aria-valuetext', 'Silent');
        expect(meter('Right')).toHaveAttribute('aria-valuetext', 'Silent');
    });

    it('clamps an over-range peak to a full bar and the top of the range', async () => {
        // peak 2 → dB ≈ 6.02 → percent clamps to 1 → full width.
        await setPeaks(2.0, 2.0);
        render(<OutputMeter deviceId={DEVICE} />);

        expect(fillPercent('Left')).toBe(100);
        expect(fillPercent('Right')).toBe(100);
        expect(meter('Left')).toHaveAttribute('aria-valuenow', '6');
    });
});
