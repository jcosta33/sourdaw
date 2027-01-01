import { render } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { LevelMeter } from '../LevelMeter';

const mocks = vi.hoisted(() => ({
    getMasterPeakLevel: vi.fn<(frameTime?: number) => number | null>(() => 0),
    getTrackPeakLevel: vi.fn(() => 0),
    getMasterStereoPeak: vi.fn<(frameTime?: number) => { left: number; right: number } | null>(() => null),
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
        getMasterStereoPeak: mocks.getMasterStereoPeak,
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

type MeterProps = Parameters<typeof LevelMeter>[0];

const renderMeter = (props: MeterProps = { side: 'left' }) => {
    const { container, unmount } = render(<LevelMeter {...props} />);
    const meter = container.querySelector<HTMLElement>('[role="meter"]')!;
    const bar = container.querySelector<HTMLElement>('[data-role="meter-bar"]')!;
    const vu = container.querySelector<HTMLElement>('[data-role="meter-vu"]')!;
    const peak = container.querySelector<HTMLElement>('[data-role="meter-peak"]')!;
    const gaps = container.querySelector<HTMLElement>('[data-role="meter-gaps"]')!;
    const hold = container.querySelector<HTMLElement>('[data-role="meter-peak-hold"]')!;
    return { meter, bar, vu, peak, gaps, hold, unmount };
};

const covered = (element: HTMLElement): string => element.style.getPropertyValue('--meter-covered');
const coveredPercent = (element: HTMLElement): number => Number.parseFloat(covered(element));

/** One frame at `time` with both sides of the master bus reading `level`. */
const tickMaster = (level: number | null, time = 0, deltaMs = 16): void => {
    const reading = level === null ? null : { left: level, right: level };
    mocks.getMasterStereoPeak.mockReturnValue(reading);
    mocks.scheduledTick!(time, deltaMs);
};

describe('LevelMeter', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.scheduledTick = null;
        mocks.getMasterStereoPeak.mockReturnValue({ left: 0, right: 0 });
        mocks.getTrackPeakLevel.mockReturnValue(0);
    });

    it('is a named meter that reads "unavailable" and draws no bar before the first frame', () => {
        const { meter, bar, hold } = renderMeter({ trackId: 'track-17' });

        expect(meter).toHaveAccessibleName('Level meter');
        expect(meter).toHaveAttribute('aria-valuemin', '-60');
        expect(meter).toHaveAttribute('aria-valuemax', '0');
        expect(meter).toHaveAttribute('aria-valuenow', '-60');
        expect(meter).toHaveAttribute('aria-valuetext', 'unavailable');
        expect(bar).not.toBeVisible();
        expect(hold).not.toBeVisible();
    });

    it('steps the colours at -12 and -3 dB on the -60 to 0 dB scale', () => {
        const { meter, vu, peak } = renderMeter();

        expect(meter.style.getPropertyValue('--meter-hot-from')).toBe('80%');
        expect(meter.style.getPropertyValue('--meter-clip-from')).toBe('95%');
        expect(peak.className).toContain(
            'var(--color-meter-safe)_var(--meter-hot-from),var(--color-meter-hot)_var(--meter-hot-from)_var(--meter-clip-from),var(--color-meter-clip)_var(--meter-clip-from)'
        );
        expect(vu.className).toContain('linear-gradient(to_top,var(--color-meter-safe)');
        expect(vu).toHaveClass('opacity-35');
    });

    it('paints the dim VU fill behind the peak, then the LED gaps and hold line', () => {
        const { bar, gaps } = renderMeter();
        const layerRoles = Array.from(bar.children).map((child) => child.getAttribute('data-role'));

        expect(layerRoles).toEqual(['meter-vu', 'meter-peak', 'meter-gaps', 'meter-peak-hold']);
        expect(gaps.className).toContain(
            'repeating-linear-gradient(0deg,transparent_0_2px,var(--color-bg-well)_2px_3px)'
        );
        expect(gaps).toHaveClass('forced-colors:hidden');
    });

    it('covers the share of the scale the level has not reached', () => {
        const { meter, bar } = renderMeter();

        // 0.5 is -6.0 dB, 90% of the way from the -60 dB floor to 0 dB.
        tickMaster(0.5);

        expect(bar).toBeVisible();
        expect(covered(meter)).toBe('10.0%');
        expect(meter).toHaveAttribute('aria-valuetext', '−6.0 dB');
        expect(meter).toHaveAttribute('aria-valuenow', '-6.0');
    });

    it('draws measured silence as a fully covered bar and an unmeasured bus as no bar', () => {
        const { meter, bar, vu, hold } = renderMeter();

        tickMaster(0);
        expect(bar).toBeVisible();
        expect(covered(meter)).toBe('100.0%');
        expect(covered(vu)).toBe('100.0%');
        expect(hold).not.toBeVisible();

        tickMaster(null, 16);
        expect(bar).not.toBeVisible();
        expect(hold).not.toBeVisible();
        expect(meter).toHaveAttribute('aria-valuetext', 'unavailable');
    });

    it('shows the live level again once the tap returns, even at the level it had before', () => {
        const { meter, bar } = renderMeter();
        tickMaster(0.5);
        tickMaster(null, 16);

        tickMaster(0.5, 32);

        expect(bar).toBeVisible();
        expect(covered(meter)).toBe('10.0%');
        expect(meter).toHaveAttribute('aria-valuetext', '−6.0 dB');
    });

    it('shows the smoothed VU/RMS charge separately from the instantaneous peak', () => {
        const { meter, vu } = renderMeter();

        tickMaster(0.5, 0);
        expect(covered(meter)).toBe('10.0%');
        const firstVuCover = coveredPercent(vu);
        expect(firstVuCover).toBeGreaterThan(10);

        for (let frame = 1; frame <= 19; frame += 1) {
            tickMaster(0.5, frame * 16);
        }
        const settledVuCover = coveredPercent(vu);
        expect(covered(meter)).toBe('10.0%');
        expect(settledVuCover).toBeLessThan(firstVuCover);
        expect(settledVuCover).toBeGreaterThan(10);
        expect(settledVuCover).toBeLessThan(20);

        // 0.1 is -20.0 dB: 66.7% of the scale is lit, leaving 33.3% covered at the top.
        tickMaster(0.1, 400);
        expect(covered(meter)).toBe('33.3%');
        expect(coveredPercent(vu)).toBeLessThan(33.3);

        for (let frame = 1; frame <= 100; frame += 1) {
            tickMaster(0.1, 400 + frame * 16);
        }
        expect(Math.abs(coveredPercent(vu) - coveredPercent(meter))).toBeLessThan(1);
    });

    it('keeps the peak-hold line at the top until the hold window, then lets it fall and disappear', () => {
        const { meter, hold } = renderMeter();
        expect(hold).toHaveClass('h-[1.5px]', 'bg-[var(--color-meter-peakHold)]');

        tickMaster(1, 0);
        expect(covered(meter)).toBe('0.0%');
        expect(hold).toBeVisible();
        expect(Number.parseFloat(hold.style.top)).toBe(0);

        tickMaster(0, 500);
        expect(hold).toBeVisible();
        expect(Number.parseFloat(hold.style.top)).toBe(0);

        tickMaster(0, 1600);
        expect(hold).toBeVisible();
        expect(Number.parseFloat(hold.style.top)).toBeGreaterThan(0);

        for (let frame = 0; frame < 60; frame += 1) {
            tickMaster(0, 2000 + frame * 16);
        }
        expect(hold).not.toBeVisible();
    });

    it('announces an over as measured while the bar stops at full scale', () => {
        const { meter } = renderMeter();

        tickMaster(1.5);

        expect(meter).toHaveAttribute('aria-valuetext', '3.5 dB');
        expect(meter).toHaveAttribute('aria-valuenow', '0.0');
        expect(covered(meter)).toBe('0.0%');
    });

    it('draws an infinite peak as full scale, announces "+∞ dB", and recovers', () => {
        const { meter, vu, hold } = renderMeter();

        tickMaster(Number.POSITIVE_INFINITY);
        expect(meter).toHaveAttribute('aria-valuetext', '+∞ dB');
        expect(meter).toHaveAttribute('aria-valuenow', '0.0');
        expect(covered(meter)).toBe('0.0%');
        expect(Number.isFinite(coveredPercent(vu))).toBe(true);
        expect(hold).toBeVisible();
        expect(Number.isFinite(Number.parseFloat(hold.style.top))).toBe(true);

        tickMaster(0.1, 16);
        expect(meter).toHaveAttribute('aria-valuetext', '−20.0 dB');
        expect(covered(meter)).toBe('33.3%');
        expect(Number.isFinite(coveredPercent(vu))).toBe(true);

        // Ten frames past the hold window move the held line down from the top.
        // A steady lower level would re-latch the hold there, so the disappearance
        // phase below drops to silence.
        for (let frame = 0; frame < 10; frame += 1) {
            tickMaster(0.1, 2000 + frame * 16);
        }

        expect(Number.isFinite(coveredPercent(vu))).toBe(true);
        expect(hold).toBeVisible();
        expect(Number.parseFloat(hold.style.top)).toBeGreaterThan(0);

        for (let frame = 0; frame < 60; frame += 1) {
            tickMaster(0, 3000 + frame * 16);
        }

        expect(covered(meter)).toBe('100.0%');
        expect(Number.isFinite(coveredPercent(vu))).toBe(true);
        expect(hold).not.toBeVisible();
    });

    it('drops the VU charge so no partial RMS fill survives the outage', () => {
        const { vu } = renderMeter();

        tickMaster(1, 0);
        expect(coveredPercent(vu)).toBeLessThan(100);

        tickMaster(null, 16);
        tickMaster(0, 32);

        expect(covered(vu)).toBe('100.0%');
    });

    it('drops the held peak so a stale hold line does not survive the outage', () => {
        const { meter, hold } = renderMeter();

        tickMaster(1, 0);
        expect(hold).toBeVisible();
        expect(Number.parseFloat(hold.style.top)).toBe(0);

        tickMaster(null, 16);
        expect(hold).not.toBeVisible();

        tickMaster(0, 32);

        expect(hold).not.toBeVisible();
        expect(covered(meter)).toBe('100.0%');
    });

    it('keeps the peak bar and announced value still while the VU layer follows its ballistics', () => {
        const { meter, vu, hold } = renderMeter();
        tickMaster(0.5);
        const peakSetProperty = vi.spyOn(meter.style, 'setProperty');
        const meterSetAttribute = vi.spyOn(meter, 'setAttribute');
        const holdSetProperty = vi.spyOn(hold.style, 'setProperty');
        const vuCoverBefore = covered(vu);

        tickMaster(0.5, 16);

        expect(peakSetProperty).not.toHaveBeenCalled();
        expect(meterSetAttribute).not.toHaveBeenCalled();
        expect(holdSetProperty).not.toHaveBeenCalled();
        expect(covered(meter)).toBe('10.0%');
        expect(meter).toHaveAttribute('aria-valuetext', '−6.0 dB');
        expect(covered(vu)).not.toBe(vuCoverBefore);
    });

    it('unregisters its frame tick on unmount', () => {
        const { unmount } = renderMeter();
        const id = mocks.register.mock.calls[0]![0] as string;

        unmount();

        expect(mocks.unregister).toHaveBeenCalledWith(id);
    });

    it('forwards the exact scheduler frame to the master side peak query', () => {
        renderMeter({ side: 'right' });
        expect(mocks.scheduledTick).not.toBeNull();

        mocks.scheduledTick!(123.456, 16);

        expect(mocks.getMasterStereoPeak).toHaveBeenCalledExactlyOnceWith(123.456);
        expect(mocks.getTrackPeakLevel).not.toHaveBeenCalled();
    });

    it('forwards the exact scheduler frame to the track peak query', () => {
        renderMeter({ trackId: 'track-17' });
        expect(mocks.scheduledTick).not.toBeNull();

        mocks.scheduledTick!(123.456, 16);

        expect(mocks.getTrackPeakLevel).toHaveBeenCalledExactlyOnceWith('track-17', 123.456);
        expect(mocks.getMasterPeakLevel).not.toHaveBeenCalled();
        expect(mocks.getMasterStereoPeak).not.toHaveBeenCalled();
    });

    it('draws one side of the master bus per meter, and no bar while nothing is measured', () => {
        const sides = (['left', 'right'] as const).map((side) => {
            const { container } = render(<LevelMeter side={side} />);
            const meter = container.querySelector<HTMLElement>('[role="meter"]')!;
            const bar = container.querySelector<HTMLElement>('[data-role="meter-bar"]')!;
            const vu = container.querySelector<HTMLElement>('[data-role="meter-vu"]')!;
            const hold = container.querySelector<HTMLElement>('[data-role="meter-peak-hold"]')!;
            return { meter, bar, vu, hold, tick: mocks.scheduledTick! };
        });
        const tickBoth = (time: number): void => {
            for (const side of sides) {
                side.tick(time, 16);
            }
        };
        const [left, right] = sides;
        expect(left!.meter).toHaveAccessibleName('Level meter, left');
        expect(right!.meter).toHaveAccessibleName('Level meter, right');

        mocks.getMasterStereoPeak.mockReturnValue({ left: 0.5, right: 0 });
        tickBoth(0);
        expect(covered(left!.meter)).toBe('10.0%');
        expect(covered(right!.meter)).toBe('100.0%');
        expect(mocks.getMasterStereoPeak).toHaveBeenCalledWith(0);
        expect(coveredPercent(left!.vu)).toBeLessThan(100);
        expect(covered(right!.vu)).toBe('100.0%');
        expect(left!.hold).toBeVisible();
        expect(Number.parseFloat(left!.hold.style.top)).toBe(10);
        expect(right!.hold).not.toBeVisible();

        mocks.getMasterStereoPeak.mockReturnValue(null);
        tickBoth(16);
        expect(left!.bar).not.toBeVisible();
        expect(right!.bar).not.toBeVisible();
        expect(right!.meter).toHaveAttribute('aria-valuetext', 'unavailable');
    });

    it('falls the peak-hold line at the same rate at 60 Hz and 120 Hz using elapsed time', () => {
        const meter60 = renderMeter();
        const tick60 = mocks.scheduledTick!;
        const meter120 = renderMeter();
        const tick120 = mocks.scheduledTick!;

        const runHalfSecondFall = (
            tick: (currentTime: DOMHighResTimeStamp, deltaMs: number) => void,
            hold: HTMLElement,
            frameMs: number,
            frames: number
        ): void => {
            mocks.getMasterStereoPeak.mockReturnValue({ left: 1, right: 1 });
            tick(0, frameMs);
            mocks.getMasterStereoPeak.mockReturnValue({ left: 0, right: 0 });
            tick(1500, frameMs);
            expect(hold).toBeVisible();
            expect(Number.parseFloat(hold.style.top)).toBe(0);

            for (let frame = 1; frame <= frames; frame += 1) {
                mocks.getMasterStereoPeak.mockReturnValue({ left: 0, right: 0 });
                tick(1500 + frame * frameMs, frameMs);
            }
        };

        runHalfSecondFall(tick60, meter60.hold, 1000 / 60, 30);
        runHalfSecondFall(tick120, meter120.hold, 1000 / 120, 60);

        expect(meter60.hold).toBeVisible();
        expect(meter120.hold).toBeVisible();
        expect(meter60.hold.style.top).toBe(meter120.hold.style.top);
        expect(meter60.hold.style.top).toBe('13.3%');
    });

    it('clamps elapsed frame time at 100 ms on long pauses so hold and VU do not jump', () => {
        const paused = renderMeter();
        const tickPaused = mocks.scheduledTick!;
        const capped = renderMeter();
        const tickCapped = mocks.scheduledTick!;

        const primeAndDrop = (
            tick: (currentTime: DOMHighResTimeStamp, deltaMs: number) => void,
            pauseTime: number,
            pauseDeltaMs: number
        ): void => {
            mocks.getMasterStereoPeak.mockReturnValue({ left: 1, right: 1 });
            tick(0, 16);
            mocks.getMasterStereoPeak.mockReturnValue({ left: 0, right: 0 });
            tick(1500, 16);
            mocks.getMasterStereoPeak.mockReturnValue({ left: 0, right: 0 });
            tick(pauseTime, pauseDeltaMs);
        };

        primeAndDrop(tickPaused, 6500, 5000);
        primeAndDrop(tickCapped, 1600, 100);

        expect(paused.hold).toBeVisible();
        expect(paused.hold.style.top).toBe('1.9%');
        expect(paused.hold.style.top).toBe(capped.hold.style.top);
        expect(covered(paused.vu)).toBe(covered(capped.vu));
    });

    it('ignores non-positive and non-finite deltaMs values without corrupting hold or VU state', () => {
        const { vu, hold } = renderMeter();

        tickMaster(1, 0, 16);
        tickMaster(0, 1500, 16);
        tickMaster(0, 1600, 16);

        const holdTopAfterFirstDrop = hold.style.top;
        const vuCoverAfterFirstDrop = covered(vu);

        tickMaster(0, 1616, 0);
        tickMaster(0, 1632, -50);
        tickMaster(0, 1648, Number.NaN);

        expect(hold).toBeVisible();
        expect(hold.style.top).toBe(holdTopAfterFirstDrop);
        expect(Number.isFinite(Number.parseFloat(hold.style.top))).toBe(true);
        expect(covered(vu)).toBe(vuCoverAfterFirstDrop);
        expect(Number.isFinite(coveredPercent(vu))).toBe(true);
    });
});
