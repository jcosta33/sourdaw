import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { measureDutchOvenDecay } from '#/modules/AudioEngine/useCases';

import { useDutchOvenDecay } from '../useDutchOvenDecay';

vi.mock('#/modules/AudioEngine/useCases', () => ({
    measureDutchOvenDecay: vi.fn(),
}));

type Measurement = Awaited<ReturnType<typeof measureDutchOvenDecay>>;

const DECAYS: Measurement = {
    state: 'decays',
    bands: [
        {
            frequencyHz: 1000,
            secondsToDrop: { 10: 0.5, 20: 1, 30: 1.5, 40: 2, 50: 2.5, 60: 3 },
        },
    ],
};

async function afterDebounce(): Promise<void> {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
    });
}

function renderDecay(parameterValues: Record<string, number>) {
    return renderHook((values: Record<string, number>) => useDutchOvenDecay(values), {
        initialProps: parameterValues,
    });
}

describe('useDutchOvenDecay', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.mocked(measureDutchOvenDecay).mockReset().mockResolvedValue(DECAYS);
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('measures the saved values once they rest', async () => {
        const hook = renderDecay({ decay: 0.1 });
        hook.rerender({ decay: 0.2 });
        hook.rerender({ decay: 0.3 });
        expect(measureDutchOvenDecay).not.toHaveBeenCalled();

        await afterDebounce();

        expect(measureDutchOvenDecay).toHaveBeenCalledExactlyOnceWith({ decay: 0.3 }, expect.any(AbortSignal));
        expect(hook.result.current).toEqual({ kind: 'decays', bands: DECAYS.bands });
    });

    it('keeps the last curve while a newer value is measured, and cancels the one it replaces', async () => {
        const hook = renderDecay({ decay: 0.1 });
        await afterDebounce();
        vi.mocked(measureDutchOvenDecay).mockReturnValue(new Promise(() => {}));
        hook.rerender({ decay: 0.2 });
        await afterDebounce();
        const signal = vi.mocked(measureDutchOvenDecay).mock.calls[1]?.[1];

        expect(signal?.aborted).toBe(false);
        expect(hook.result.current).toEqual({ kind: 'decays', bands: DECAYS.bands });
        hook.rerender({ decay: 0.3 });

        expect(signal?.aborted).toBe(true);
    });

    it('does not measure again for equal values', async () => {
        const hook = renderDecay({ decay: 0.1 });
        await afterDebounce();

        hook.rerender({ decay: 0.1 });
        await afterDebounce();

        expect(measureDutchOvenDecay).toHaveBeenCalledOnce();
    });

    it('cancels only its own measurement when its window closes', async () => {
        vi.mocked(measureDutchOvenDecay).mockReturnValue(new Promise(() => {}));
        const closing = renderDecay({ decay: 0.1 });
        renderDecay({ decay: 0.2 });
        await afterDebounce();
        const [first, second] = vi.mocked(measureDutchOvenDecay).mock.calls.map(([, signal]) => signal);

        closing.unmount();

        expect(first?.aborted).toBe(true);
        expect(second?.aborted).toBe(false);
    });

    it('shows nothing invented when the measurement fails', async () => {
        const hook = renderDecay({ decay: 0.1 });
        await afterDebounce();
        vi.mocked(measureDutchOvenDecay).mockRejectedValue(new Error('unreachable executed'));
        hook.rerender({ decay: 0.2 });

        await afterDebounce();

        expect(hook.result.current).toEqual({ kind: 'failed' });
    });
});
