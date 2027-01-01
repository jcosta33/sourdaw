import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LoopStationBarReadout } from '../LoopStationBarReadout';

const playhead = vi.hoisted(() => ({ current: 0 }));

vi.mock('#/modules/Transport/stores', () => ({
    playheadPositionRef: playhead,
}));

describe('LoopStationBarReadout', () => {
    let rafCallbacks: Map<number, FrameRequestCallback>;
    let nextRafId: number;
    let rafSpy: ReturnType<typeof vi.spyOn>;
    let cancelSpy: ReturnType<typeof vi.spyOn>;

    const tick = (): void => {
        const pending = [...rafCallbacks.values()];
        rafCallbacks.clear();
        act(() => {
            for (const cb of pending) {
                cb(performance.now());
            }
        });
    };

    const readout = () => screen.getByText('Bar').closest('[aria-live="polite"]');

    beforeEach(() => {
        rafCallbacks = new Map();
        nextRafId = 1;
        playhead.current = 0;
        rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
            const id = nextRafId++;
            rafCallbacks.set(id, cb);
            return id;
        });
        cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id: number) => {
            rafCallbacks.delete(id);
        });
    });

    afterEach(() => {
        playhead.current = 0;
        vi.restoreAllMocks();
    });

    it('renders the live playhead immediately on mount when ticking mid-playback', () => {
        playhead.current = 32;
        render(<LoopStationBarReadout syncToTransport isTicking numerator={4} discretePlayheadPosition={0} />);

        expect(readout()).toHaveTextContent('Bar 9.1');
        expect(readout()).toHaveAttribute('aria-live', 'polite');
        expect(readout()).toHaveAttribute('aria-atomic', 'true');
        expect(rafSpy).toHaveBeenCalledTimes(1);
    });

    it('updates textContent only when the formatted bar.beat changes across rAF ticks', () => {
        playhead.current = 0;
        render(<LoopStationBarReadout syncToTransport isTicking numerator={4} discretePlayheadPosition={0} />);

        const value = screen.getByText('1.1');
        const setTextContent = vi.spyOn(value, 'textContent', 'set');

        playhead.current = 0.5;
        tick();
        expect(setTextContent).not.toHaveBeenCalled();

        playhead.current = 1.1;
        tick();
        expect(setTextContent).toHaveBeenCalledTimes(1);
        expect(readout()).toHaveTextContent('Bar 1.2');
    });

    it('cancels rAF and snaps to discretePlayheadPosition when ticking stops', () => {
        playhead.current = 6;
        const { rerender } = render(
            <LoopStationBarReadout syncToTransport isTicking numerator={4} discretePlayheadPosition={0} />
        );
        expect(readout()).toHaveTextContent('Bar 2.3');

        const rafCallsBeforeStop = rafSpy.mock.calls.length;
        rerender(
            <LoopStationBarReadout syncToTransport isTicking={false} numerator={4} discretePlayheadPosition={5.142} />
        );

        expect(cancelSpy).toHaveBeenCalled();
        expect(readout()).toHaveTextContent('Bar 2.2');
        expect(rafSpy).toHaveBeenCalledTimes(rafCallsBeforeStop);

        playhead.current = 32;
        tick();
        expect(readout()).toHaveTextContent('Bar 2.2');
    });

    it('renders Free under its Bar label and skips or cancels rAF when syncToTransport is false', () => {
        const { rerender } = render(
            <LoopStationBarReadout syncToTransport={false} isTicking numerator={4} discretePlayheadPosition={8} />
        );

        expect(screen.getByText('Free')).toBeInTheDocument();
        expect(readout()).toHaveTextContent('Bar Free');
        expect(rafSpy).not.toHaveBeenCalled();

        rerender(<LoopStationBarReadout syncToTransport isTicking numerator={4} discretePlayheadPosition={0} />);
        expect(rafSpy).toHaveBeenCalledTimes(1);

        rerender(
            <LoopStationBarReadout syncToTransport={false} isTicking numerator={4} discretePlayheadPosition={8} />
        );
        expect(cancelSpy).toHaveBeenCalled();
        expect(rafSpy).toHaveBeenCalledTimes(1);
        expect(screen.getByText('Free')).toBeInTheDocument();
    });

    it('reformats immediately when numerator changes', () => {
        playhead.current = 6;
        const { rerender } = render(
            <LoopStationBarReadout syncToTransport isTicking numerator={4} discretePlayheadPosition={0} />
        );
        expect(readout()).toHaveTextContent('Bar 2.3');

        rerender(<LoopStationBarReadout syncToTransport isTicking numerator={3} discretePlayheadPosition={0} />);
        expect(readout()).toHaveTextContent('Bar 3.1');

        playhead.current = 9;
        tick();
        expect(readout()).toHaveTextContent('Bar 4.1');
    });

    it('cancels the active rAF loop on unmount', () => {
        const { unmount } = render(
            <LoopStationBarReadout syncToTransport isTicking numerator={4} discretePlayheadPosition={0} />
        );
        expect(rafSpy).toHaveBeenCalledTimes(1);

        unmount();
        expect(cancelSpy).toHaveBeenCalledWith(1);
    });
});
