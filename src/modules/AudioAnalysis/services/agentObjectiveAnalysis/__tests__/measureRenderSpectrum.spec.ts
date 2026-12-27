import { describe, expect, it } from 'vitest';

import { measureRenderSpectrum } from '../measureRenderSpectrum';

const SAMPLE_RATE = 48_000;

function sine(hz: number): Float32Array {
    const channel = new Float32Array(SAMPLE_RATE);
    for (let index = 0; index < channel.length; index++) {
        channel[index] = 0.5 * Math.sin((2 * Math.PI * hz * index) / SAMPLE_RATE);
    }
    return channel;
}

describe('measureRenderSpectrum', () => {
    it('places a pure tone at its own frequency in the 8192-point Hann spectrum', () => {
        for (const hz of [35, 55, 1000, 8000]) {
            const channel = sine(hz);
            const readings = measureRenderSpectrum({
                channels: [channel],
                length: channel.length,
                sampleRate: SAMPLE_RATE,
            });
            expect(readings, `${hz} Hz tone`).not.toBeNull();
            expect(Math.abs((readings?.centroidHz ?? 0) - hz), `${hz} Hz centroid`).toBeLessThan(1.5);
        }
    });
});
