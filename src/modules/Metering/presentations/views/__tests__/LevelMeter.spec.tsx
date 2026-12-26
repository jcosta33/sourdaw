import { render } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { LevelMeter } from '../LevelMeter';

const mocks = vi.hoisted(() => ({
    getMasterPeakLevel: vi.fn<(frameTime?: number) => number | null>(() => 0),
    getTrackPeakLevel: vi.fn(() => 0),
    register: vi.fn(),
    unregister: vi.fn(),
    scheduledTick: null as ((currentTime: DOMHighResTimeStamp, deltaMs: number) => void) | null,
}));

vi.mock('#/modules/AudioEngine/useCases', async () => {
    const actual = await vi.importActual<typeof import('#/modules/AudioEngine/useCases')>(
        '#/modules/AudioEngine/useCases'
    );

    return {
        ...actual,
        getMasterPeakLevel: mocks.getMasterPeakLevel,
        getTrackPeakLevel: mocks.getTrackPeakLevel,
    };
});

vi.mock('#/utils/DOM/AnimationScheduler', () => ({
    animationScheduler: {
        register: mocks.register.mockImplementation(
            (_id: string, callback: (currentTime: DOMHighResTimeStamp, deltaMs: number) => void) => {
                mocks.scheduledTick = callback;
            }
        ),
        unregister: mocks.unregister,
    },
}));

const renderMeter = (trackId: string | null = null) => {
    const { container, unmount } = render(<LevelMeter trackId={trackId} />);
    const meter = container.querySelector<HTMLElement>('[role="meter"]')!;
    const bar = container.querySelector<HTMLElement>('[data-role="meter-bar"]')!;
    return { meter, bar, unmount };
};

const covered = (meter: HTMLElement): string => meter.style.getPropertyValue('--meter-covered');

/** One frame at `time` with the master bus reading `level`. */
const tickMaster = (level: number | null, time = 0): void => {
    mocks.getMasterPeakLevel.mockReturnValue(level);
    mocks.scheduledTick!(time, 16);
};

describe('LevelMeter', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.scheduledTick = null;
        mocks.getMasterPeakLevel.mockReturnValue(0);
        mocks.getTrackPeakLevel.mockReturnValue(0);
    });

    it('is a named meter that reads "unavailable" and draws no bar before the first frame', () => {
        const { meter, bar } = renderMeter();

        expect(meter).toHaveAccessibleName('Level meter');
        expect(meter).toHaveAttribute('aria-valuemin', '-60');
        expect(meter).toHaveAttribute('aria-valuemax', '0');
        expect(meter).toHaveAttribute('aria-valuenow', '-60');
        expect(meter).toHaveAttribute('aria-valuetext', 'unavailable');
        expect(bar).not.toBeVisible();
    });

    it('steps the colours at -12 and -3 dB on the -60 to 0 dB scale', () => {
        const { meter, bar } = renderMeter();

        expect(meter.style.getPropertyValue('--meter-hot-from')).toBe('80%');
        expect(meter.style.getPropertyValue('--meter-clip-from')).toBe('95%');
        expect(bar.className).toContain(
            'var(--color-meter-safe)_var(--meter-hot-from),var(--color-meter-hot)_var(--meter-hot-from)_var(--meter-clip-from),var(--color-meter-clip)_var(--meter-clip-from)'
        );
    });

    it('covers the share of the scale the level has not reached', () => {
        const { meter, bar } = renderMeter();

        // 0.5 is -6.0 dB, 90% of the way from the -60 dB floor to 0 dB.
        tickMaster(0.5);

        expect(bar).toBeVisible();
        expect(covered(meter)).toBe('10.0%');
        expect(meter).toHaveAttribute('aria-valuetext', '-6.0 dB');
        expect(meter).toHaveAttribute('aria-valuenow', '-6.0');
    });

    it('draws measured silence as a fully covered bar and an unmeasured bus as no bar', () => {
        const { meter, bar } = renderMeter();

        tickMaster(0);
        expect(bar).toBeVisible();
        expect(covered(meter)).toBe('100.0%');

        tickMaster(null, 16);
        expect(bar).not.toBeVisible();
        expect(meter).toHaveAttribute('aria-valuetext', 'unavailable');
    });

    it('shows the live level again once the tap returns, even at the level it had before', () => {
        const { meter, bar } = renderMeter();
        tickMaster(0.5);
        tickMaster(null, 16);

        tickMaster(0.5, 32);

        expect(bar).toBeVisible();
        expect(covered(meter)).toBe('10.0%');
        expect(meter).toHaveAttribute('aria-valuetext', '-6.0 dB');
    });

    it('announces an over as measured while the bar stops at full scale', () => {
        const { meter } = renderMeter();

        tickMaster(1.5);

        expect(meter).toHaveAttribute('aria-valuetext', '3.5 dB');
        expect(meter).toHaveAttribute('aria-valuenow', '0.0');
        expect(covered(meter)).toBe('0.0%');
    });

    it('draws an infinite peak as full scale, announces "+∞ dB", and recovers', () => {
        const { meter } = renderMeter();

        tickMaster(Number.POSITIVE_INFINITY);
        expect(meter).toHaveAttribute('aria-valuetext', '+∞ dB');
        expect(meter).toHaveAttribute('aria-valuenow', '0.0');
        expect(covered(meter)).toBe('0.0%');

        tickMaster(0.1, 16);
        expect(meter).toHaveAttribute('aria-valuetext', '-20.0 dB');
        expect(covered(meter)).toBe('33.3%');
    });

    it('leaves the DOM alone on a frame that reads the same', () => {
        const { meter } = renderMeter();
        tickMaster(0.5);
        const setProperty = vi.spyOn(meter.style, 'setProperty');
        const setAttribute = vi.spyOn(meter, 'setAttribute');

        tickMaster(0.5, 16);

        expect(setProperty).not.toHaveBeenCalled();
        expect(setAttribute).not.toHaveBeenCalled();
    });

    it('unregisters its frame tick on unmount', () => {
        const { unmount } = renderMeter();
        const id = mocks.register.mock.calls[0]![0] as string;

        unmount();

        expect(mocks.unregister).toHaveBeenCalledWith(id);
    });

    it.each([null, 'track-17'])('forwards the exact scheduler frame to the %s peak query', (trackId) => {
        renderMeter(trackId);
        expect(mocks.scheduledTick).not.toBeNull();
        mocks.scheduledTick!(123.456, 16);
        if (trackId === null) {
            expect(mocks.getMasterPeakLevel).toHaveBeenCalledExactlyOnceWith(123.456);
            expect(mocks.getTrackPeakLevel).not.toHaveBeenCalled();
        } else {
            expect(mocks.getTrackPeakLevel).toHaveBeenCalledExactlyOnceWith(trackId, 123.456);
            expect(mocks.getMasterPeakLevel).not.toHaveBeenCalled();
        }
    });
});
