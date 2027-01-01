import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getMasterPeakLevel } from '#/modules/AudioEngine/useCases';

import { StatusBarMasterOutput } from '../StatusBarMasterOutput';

const scheduled = vi.hoisted((): { tick: ((frameTime: number) => void) | null } => ({ tick: null }));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    getMasterPeakLevel: vi.fn(),
}));
vi.mock('#/utils/DOM/AnimationScheduler', () => ({
    animationScheduler: {
        register: (_id: string, tick: (frameTime: number) => void) => {
            scheduled.tick = tick;
        },
        unregister: () => {},
    },
}));

/** Mounts the status bar's output metric and runs one frame with the given linear peak. */
function frameAt(level: number | null): { text: string; covered: string } {
    vi.mocked(getMasterPeakLevel).mockReturnValue(level);
    render(<StatusBarMasterOutput />);
    scheduled.tick!(performance.now());

    return {
        text: screen.getByTestId('status-level').textContent,
        covered: screen.getByTestId('output-meter-scale').style.getPropertyValue('--meter-covered'),
    };
}

describe('StatusBarMasterOutput', () => {
    beforeEach(() => {
        scheduled.tick = null;
        vi.mocked(getMasterPeakLevel).mockReset();
    });

    it('reads the meter at the time of each frame', () => {
        render(<StatusBarMasterOutput />);

        scheduled.tick!(0);
        expect(getMasterPeakLevel).toHaveBeenLastCalledWith(0);
        scheduled.tick!(123.456);
        expect(getMasterPeakLevel).toHaveBeenLastCalledWith(123.456);
    });

    it('writes the master level as dB (20*log10) and fills the meter to it', () => {
        // 0.5 amplitude is about -6.0 dB, a tenth short of the top of the -60 to 0 dB scale.
        expect(frameAt(0.5)).toEqual({ text: '−6.0 dB', covered: '10.0%' });
    });

    it('shows "n/a", never a dB reading, when the master meter is unavailable', () => {
        expect(frameAt(null)).toEqual({ text: 'n/a', covered: '100.0%' });
    });

    it('shows −∞ dB when the master level is zero', () => {
        expect(frameAt(0).text).toBe('−∞ dB');
    });

    it.each([
        { peak: 'the float residue of an idle engine', level: 1.5e-16 },
        { peak: 'exactly on the meter floor of -60 dB', level: 0.001 },
    ])('shows −∞ dB, with nothing filled, for a peak that is $peak', ({ level }) => {
        expect(frameAt(level)).toEqual({ text: '−∞ dB', covered: '100.0%' });
    });

    it('still reads a figure just above the meter floor', () => {
        // 0.0011 amplitude is about -59.2 dB.
        expect(frameAt(0.0011).text).toBe('−59.2 dB');
    });

    it('shows +∞ dB, not "Infinity dB", when the master peak is infinite', () => {
        expect(frameAt(Number.POSITIVE_INFINITY)).toEqual({ text: '+∞ dB', covered: '0.0%' });
    });

    it('shows −∞ dB when the master peak is NaN', () => {
        expect(frameAt(Number.NaN).text).toBe('−∞ dB');
    });

    it('keeps a finite master peak above full scale as a one-decimal dB reading', () => {
        expect(frameAt(2).text).toBe('6.0 dB');
    });
});
