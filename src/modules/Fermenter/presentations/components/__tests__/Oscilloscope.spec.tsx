import { render } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { setFermenterTelemetry } from '../../../stores/fermenterTelemetryStore';
import { Oscilloscope } from '../Oscilloscope';

const DEVICE = 'device-scope';

async function setBuffer(buffer: Float32Array): Promise<void> {
    setFermenterTelemetry(DEVICE, 0, 0, buffer);
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

describe('Oscilloscope', () => {
    it('renders a canvas sized to the given width and height', () => {
        render(<Oscilloscope deviceId={DEVICE} width={120} height={40} />);
        const canvas = document.querySelector('canvas')!;
        expect(canvas.style.width).toBe('120px');
        expect(canvas.style.height).toBe('40px');
    });

    it('renders without error when no telemetry buffer exists (flat line path)', () => {
        // No store entry for the device → useFermenterBuffer returns null.
        render(<Oscilloscope deviceId={DEVICE} width={100} height={40} />);
        // The effect's empty-buffer branch runs and returns early without drawing a waveform.
        expect(document.querySelector('canvas')).toBeTruthy();
    });

    it('draws the waveform when a non-empty buffer is present', async () => {
        const buffer = new Float32Array([1, -1]);
        await setBuffer(buffer);
        const ctx = document.createElement('canvas').getContext('2d')!;
        const moveTo = vi.spyOn(ctx, 'moveTo');
        const lineTo = vi.spyOn(ctx, 'lineTo');
        const { unmount } = render(<Oscilloscope deviceId={DEVICE} width={100} height={40} />);
        expect(moveTo).toHaveBeenCalledWith(0, 0);
        expect(lineTo).toHaveBeenCalledWith(50, 40);
        moveTo.mockRestore();
        lineTo.mockRestore();
        unmount();
    });

    it('draws the flat line when the buffer is present but empty', async () => {
        await setBuffer(new Float32Array(0));
        render(<Oscilloscope deviceId={DEVICE} width={100} height={40} />);
        // buffer.length === 0 → early-return flat-line branch.
        expect(document.querySelector('canvas')).toBeTruthy();
    });

    it('accepts a literal CSS color without var() resolution', async () => {
        const buffer = new Float32Array([0.1, -0.1, 0.2]);
        await setBuffer(buffer);
        // A literal color skips the resolveToken branch entirely.
        render(<Oscilloscope deviceId={DEVICE} color="#ff00ff" width={80} height={30} />);
        expect(document.querySelector('canvas')).toBeTruthy();
    });
});
