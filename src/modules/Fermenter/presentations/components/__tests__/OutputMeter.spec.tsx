import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { setFermenterTelemetry } from '../../../stores/fermenterTelemetryStore';
import { OutputMeter } from '../OutputMeter';

const DEVICE = 'device-meter';

async function setPeaks(peakL: number, peakR: number): Promise<void> {
    setFermenterTelemetry(DEVICE, peakL, peakR, new Float32Array());
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

/**
 * Independent re-derivation of the OutputMeter DSP math, from the audio spec:
 *  - dB        = v < 0.0001 ? -60 : 20·log10(v)
 *  - percent   = clamp((dB − (−60)) / (6 − (−60)), 0, 1) = clamp((dB + 60)/66, 0, 1)
 *  - bar height (px) = max(1, percent · meterHeight)
 *  - opacity   = percent < 0.01 ? 0.2 : 1
 */
function expectedPercent(peak: number): number {
    const db = peak < 0.0001 ? -60 : 20 * Math.log10(peak);
    return Math.max(0, Math.min(1, (db + 60) / 66));
}

function barStyle(side: 'L' | 'R'): { height: string; opacity: number } {
    const label = side === 'L' ? 'L' : 'R';
    // The bar is the div preceding the L/R label.
    const labelEl = screen.getByText(label);
    const bar = labelEl.parentElement!.querySelector('div') as HTMLElement;
    const style = bar.style;
    return { height: style.height, opacity: Number(style.opacity) };
}

describe('OutputMeter', () => {
    it('renders L and R channel labels', () => {
        render(<OutputMeter deviceId={DEVICE} height={48} />);
        expect(screen.getByText('L')).toBeInTheDocument();
        expect(screen.getByText('R')).toBeInTheDocument();
    });

    it('renders a flat, dimmed bar for a silent channel (peak ≈ 0)', async () => {
        const height = 48;
        await setPeaks(0, 0);
        render(<OutputMeter deviceId={DEVICE} height={height} />);

        const l = barStyle('L');
        // Silent → percent 0 → height floored to 1px, opacity dimmed to 0.2.
        expect(l.height).toBe('1px');
        expect(l.opacity).toBe(0.2);
    });

    it('maps a mid-level peak to the proportional bar height and full opacity', async () => {
        const height = 80;
        const peak = 0.5; // dB ≈ −6.02 → peach zone, full opacity
        await setPeaks(peak, peak);
        render(<OutputMeter deviceId={DEVICE} height={height} />);

        const pct = expectedPercent(peak);
        const l = barStyle('L');
        expect(parseFloat(l.height)).toBeCloseTo(Math.max(1, pct * height), 3);
        expect(l.opacity).toBe(1);
    });

    it('reflects independent L and R peak levels in their respective bars', async () => {
        const height = 100;
        await setPeaks(1.0, 0.25);
        render(<OutputMeter deviceId={DEVICE} height={height} />);

        const lPct = expectedPercent(1.0);
        const rPct = expectedPercent(0.25);
        expect(parseFloat(barStyle('L').height)).toBeCloseTo(Math.max(1, lPct * height), 3);
        expect(parseFloat(barStyle('R').height)).toBeCloseTo(Math.max(1, rPct * height), 3);
    });

    it('clamps an over-unity peak to 100% bar height', async () => {
        const height = 50;
        // peak > 1 → dB > 0 → percent clamps to 1 → full height.
        await setPeaks(2.0, 2.0);
        render(<OutputMeter deviceId={DEVICE} height={height} />);

        expect(barStyle('L').height).toBe(`${height}px`);
        expect(barStyle('R').height).toBe(`${height}px`);
    });
});
