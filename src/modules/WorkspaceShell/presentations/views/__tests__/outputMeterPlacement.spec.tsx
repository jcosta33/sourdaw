import { Profiler } from 'react';

import { act, render, screen } from '@testing-library/react';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { useHasTransportMeter } from '../../hooks/useHasTransportMeter';
import { StatusBarMasterOutput } from '../StatusBarMasterOutput';
import { TransportOutputMeter } from '../Transport/TransportOutputMeter';

const meter = vi.hoisted(() => ({
    level: null as number | null,
    ticks: new Map<string, (frameTime: number) => void>(),
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    getMasterPeakLevel: () => meter.level,
}));
vi.mock('#/utils/DOM/AnimationScheduler', () => ({
    animationScheduler: {
        register: (id: string, tick: (frameTime: number) => void) => {
            meter.ticks.set(id, tick);
        },
        unregister: (id: string) => {
            meter.ticks.delete(id);
        },
    },
}));

const originalInnerWidth = window.innerWidth;

function setWindowWidth(width: number): void {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    act(() => {
        window.dispatchEvent(new Event('resize'));
    });
}

function frame(level: number | null): void {
    meter.level = level;
    act(() => {
        for (const tick of meter.ticks.values()) {
            tick(0);
        }
    });
}

function covered(): string {
    return screen.getByTestId('output-meter-scale').style.getPropertyValue('--meter-covered');
}

function readout(): string | null | undefined {
    return screen.getByText('Output').nextElementSibling?.textContent;
}

/** The two bars' rule for which of them mounts the meter. */
const Both = () => {
    const inTransport = useHasTransportMeter();
    return inTransport ? <TransportOutputMeter /> : <StatusBarMasterOutput />;
};

describe('master output meter', () => {
    beforeEach(() => {
        meter.level = null;
        setWindowWidth(1440);
    });

    afterAll(() => {
        setWindowWidth(originalInnerWidth);
    });

    it.each([
        { level: null, text: 'n/a', share: '100.0%' },
        { level: 0, text: '−∞ dB', share: '100.0%' },
        { level: 0.001, text: '−∞ dB', share: '100.0%' },
        { level: 1.5e-16, text: '−∞ dB', share: '100.0%' },
        { level: 10 ** (-6 / 20), text: '−6.0 dB', share: '10.0%' },
        { level: 1, text: '0.0 dB', share: '0.0%' },
        { level: Number.POSITIVE_INFINITY, text: '+∞ dB', share: '0.0%' },
        { level: Number.NaN, text: '−∞ dB', share: '100.0%' },
    ])('reads $text for a linear peak of $level', ({ level, text, share }) => {
        render(<TransportOutputMeter />);

        frame(level);

        expect(readout()).toBe(text);
        expect(covered()).toBe(share);
    });

    it('rises at once, falls slowly, and empties when nothing is measured', () => {
        render(<TransportOutputMeter />);

        frame(1);
        expect(covered()).toBe('0.0%');
        frame(0);
        expect(covered()).toBe('8.0%');
        frame(1);
        expect(covered()).toBe('0.0%');
        frame(null);
        expect(covered()).toBe('100.0%');
    });

    it('steps the colours at -12 and -3 dB on the -60 to 0 dB scale', () => {
        render(<TransportOutputMeter />);

        const scale = screen.getByTestId('output-meter-scale');
        expect(scale.style.getPropertyValue('--meter-hot-from')).toBe('80%');
        expect(scale.style.getPropertyValue('--meter-clip-from')).toBe('95%');
        expect(scale.firstElementChild?.className).toContain(
            'var(--color-meter-safe)_var(--meter-hot-from),var(--color-meter-hot)_var(--meter-hot-from)_var(--meter-clip-from),var(--color-meter-clip)_var(--meter-clip-from)'
        );
    });

    it('follows the level frame by frame without React rendering again', () => {
        const onRender = vi.fn();
        render(
            <Profiler id="meter" onRender={onRender}>
                <TransportOutputMeter />
            </Profiler>
        );
        const commits = onRender.mock.calls.length;

        frame(1);
        expect(readout()).toBe('0.0 dB');
        frame(10 ** (-6 / 20));
        expect(readout()).toBe('−6.0 dB');

        expect(onRender).toHaveBeenCalledTimes(commits);
    });

    it('runs one frame loop and stops it on unmount', () => {
        const view = render(<TransportOutputMeter />);
        expect(meter.ticks.size).toBe(1);

        view.unmount();

        expect(meter.ticks.size).toBe(0);
    });

    it('mounts one meter, in the status bar at 1295 and in the transport bar at 1296', () => {
        setWindowWidth(1295);
        render(<Both />);
        expect(screen.getByTestId('status-level')).toBeInTheDocument();
        expect(screen.queryByRole('group', { name: 'Output peak level' })).not.toBeInTheDocument();
        expect(meter.ticks.size).toBe(1);

        setWindowWidth(1296);

        expect(screen.queryByTestId('status-level')).not.toBeInTheDocument();
        expect(screen.getByRole('group', { name: 'Output peak level' })).toBeInTheDocument();
        expect(meter.ticks.size).toBe(1);
    });
});
