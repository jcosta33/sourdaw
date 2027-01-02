import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { SPECTRUM_FFT_SIZE, SPECTRUM_SMOOTHING } from '../../helpers/grandBouleSpectrumModel';
import { useSpectrumAnalyserTap } from '../useSpectrumAnalyserTap';

function createMockSourceAnalyser() {
    const dedicated = {
        fftSize: 2048,
        smoothingTimeConstant: 0.5,
        frequencyBinCount: SPECTRUM_FFT_SIZE / 2,
        getFloatFrequencyData: vi.fn(),
    } as unknown as AnalyserNode;

    const createAnalyser = vi.fn(() => dedicated);
    const source = {
        fftSize: 256,
        smoothingTimeConstant: 0.25,
        frequencyBinCount: 128,
        context: { createAnalyser },
        connect: vi.fn(),
        disconnect: vi.fn(),
    } as unknown as AnalyserNode;

    return { source, dedicated, createAnalyser };
}

describe('useSpectrumAnalyserTap', () => {
    it('does not create or connect an analyser while inactive', () => {
        const { source, createAnalyser } = createMockSourceAnalyser();
        const { result } = renderHook(() => useSpectrumAnalyserTap(source, false));

        expect(result.current).toBeNull();
        expect(createAnalyser).not.toHaveBeenCalled();
        expect(source.connect).not.toHaveBeenCalled();
    });

    it('creates a 16384-bin dedicated analyser without mutating the source track analyser', async () => {
        const { source, dedicated, createAnalyser } = createMockSourceAnalyser();
        const { result } = renderHook(() => useSpectrumAnalyserTap(source, true));

        await waitFor(() => {
            expect(result.current).toBe(dedicated);
        });
        expect(createAnalyser).toHaveBeenCalledTimes(1);
        expect(dedicated.fftSize).toBe(SPECTRUM_FFT_SIZE);
        expect(dedicated.smoothingTimeConstant).toBe(SPECTRUM_SMOOTHING);
        expect(source.connect).toHaveBeenCalledWith(dedicated);
        expect(source.fftSize).toBe(256);
        expect(source.smoothingTimeConstant).toBe(0.25);
    });

    it('disconnects only the dedicated analyser on deactivation and unmount', async () => {
        const { source, dedicated } = createMockSourceAnalyser();
        const { result, rerender, unmount } = renderHook(
            ({ active }: { active: boolean }) => useSpectrumAnalyserTap(source, active),
            { initialProps: { active: true } }
        );

        await waitFor(() => {
            expect(result.current).toBe(dedicated);
        });

        rerender({ active: false });
        expect(result.current).toBeNull();
        expect(source.disconnect).toHaveBeenCalledWith(dedicated);
        expect(source.disconnect).not.toHaveBeenCalledWith();

        rerender({ active: true });
        await waitFor(() => {
            expect(result.current).toBe(dedicated);
        });
        unmount();
        expect(source.disconnect).toHaveBeenCalledTimes(2);
        expect(source.disconnect).toHaveBeenNthCalledWith(2, dedicated);
    });
});
