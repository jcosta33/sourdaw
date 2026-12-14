import { render } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { setFermenterTelemetry } from '../../../stores/fermenterTelemetryStore';
import { SpectrumAnalyzer } from '../SpectrumAnalyzer';

const DEVICE = 'device-spec';

async function setBuffer(buffer: Float32Array): Promise<void> {
    setFermenterTelemetry(DEVICE, 0, 0, buffer);
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

describe('SpectrumAnalyzer (Fermenter)', () => {
    it('renders a canvas with the requested dimensions', () => {
        render(<SpectrumAnalyzer deviceId={DEVICE} width={120} height={40} />);
        const canvas = document.querySelector('canvas')!;
        expect(canvas.style.width).toBe('120px');
        expect(canvas.style.height).toBe('40px');
    });

    it('renders the flat baseline when no buffer is available', () => {
        // No store entry → useFermenterBuffer returns null → empty-buffer branch.
        render(<SpectrumAnalyzer deviceId={DEVICE} width={120} height={40} />);
        expect(document.querySelector('canvas')).toBeTruthy();
    });

    it('renders the flat baseline when the buffer is empty', async () => {
        await setBuffer(new Float32Array(0));
        render(<SpectrumAnalyzer deviceId={DEVICE} width={120} height={40} />);
        expect(document.querySelector('canvas')).toBeTruthy();
    });

    it('computes and draws the magnitude spectrum for a known signal', async () => {
        // A pure DC signal (all samples = 1) concentrates all energy in bin 0
        // (k=0 → freq=0 → cos/sin terms collapse). This exercises the DFT loop,
        // the max-magnitude normalization, and the bar-drawing loop.
        const buffer = new Float32Array(64).fill(1);
        await setBuffer(buffer);
        const ctx = document.createElement('canvas').getContext('2d')!;
        const fillRect = vi.spyOn(ctx, 'fillRect');
        render(<SpectrumAnalyzer deviceId={DEVICE} width={192} height={80} />);
        expect(fillRect).toHaveBeenCalledWith(1, 4, 1, 76);
        fillRect.mockRestore();
    });

    it('handles a near-silent buffer without dividing by zero', async () => {
        // maxMag < 0.0001 → normalization guards against 0 (sets maxMag = 1).
        const buffer = new Float32Array(32).fill(1e-6);
        await setBuffer(buffer);
        render(<SpectrumAnalyzer deviceId={DEVICE} width={90} height={40} />);
        expect(document.querySelector('canvas')).toBeTruthy();
    });
});
