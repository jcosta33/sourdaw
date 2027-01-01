import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { glutenMeterStore, updateGlutenMeters } from '../../../stores/glutenStore';
import { GlutenLevelHistory } from '../GlutenLevelHistory';

const DEVICE_ID = 'history-device';
const OTHER_DEVICE_ID = 'history-other-device';
const NAME = 'Level before and after, with reduction below';
/** A whole number of 16 ms steps, so readings and points line up. */
const START_MS = 16_000;

/** Loud going in, 26 dB quieter coming out, 10 dB of reduction. */
const HIT = { inputDb: 0, outputDb: -26, grDb: -10 };
const SILENCE = { inputDb: -100, outputDb: -100, grDb: 0 };

let now = START_MS;
let frames = new Map<number, FrameRequestCallback>();
let nextFrameId = 1;

function runFrames(): void {
    const due = [...frames.values()];
    frames = new Map();
    for (const frame of due) {
        frame(now);
    }
}

/** A meter tick `afterMs` later, followed by the frame the screen would draw. */
function tick(afterMs: number, reading: typeof HIT, deviceId = DEVICE_ID): void {
    now += afterMs;
    act(() => updateGlutenMeters(deviceId, reading));
    runFrames();
}

/** A frame `afterMs` later with no reading. */
function wait(afterMs: number): void {
    now += afterMs;
    runFrames();
}

let prefersReducedMotion = false;

/** The media query answers live, as a browser's does when the setting changes. */
function preferReducedMotion(reduced: boolean): void {
    prefersReducedMotion = reduced;
    vi.mocked(window.matchMedia).mockImplementation((query) => ({
        get matches() {
            return prefersReducedMotion && query === '(prefers-reduced-motion: reduce)';
        },
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
    }));
}

function drawn(container: HTMLElement, part: 'before' | 'after' | 'reduction-fill' | 'reduction-line'): string {
    return container.querySelector(`[data-slot="history-${part}"]`)?.getAttribute('d') ?? '';
}

function picture(container: HTMLElement): string[] {
    return (['before', 'after', 'reduction-fill', 'reduction-line'] as const).map((part) => drawn(container, part));
}

const EMPTY = ['', '', '', ''];

describe('GlutenLevelHistory', () => {
    beforeEach(() => {
        now = START_MS;
        frames = new Map();
        glutenMeterStore.set({});
        preferReducedMotion(false);
        vi.spyOn(performance, 'now').mockImplementation(() => now);
        vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => {
            const id = nextFrameId;
            nextFrameId += 1;
            frames.set(id, frame);
            return id;
        });
        vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    });

    afterEach(() => {
        preferReducedMotion(false);
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('names the picture and labels its parts in text', () => {
        render(<GlutenLevelHistory deviceId={DEVICE_ID} />);

        expect(screen.getByRole('img', { name: NAME })).toBeInTheDocument();
        for (const label of ['Before', 'After', 'Reduction']) {
            expect(screen.getByText(label)).toBeInTheDocument();
        }
    });

    it('keeps the drawing off all four edges of the box', () => {
        render(<GlutenLevelHistory deviceId={DEVICE_ID} />);

        // jsdom lays nothing out: the classes that place and clip the drawing's two parts are what can be read.
        const picture = screen.getByRole('img', { name: NAME });
        expect(picture).toHaveClass('inset-0');
        expect(picture).not.toHaveClass('inset-px');
        const drawing = picture.firstElementChild;
        expect(drawing).toHaveClass('inset-px', 'overflow-hidden');
        expect(drawing?.querySelectorAll('svg')).toHaveLength(2);
        expect(picture.parentElement?.querySelectorAll('svg')).toHaveLength(2);
    });

    it('gives the "Reduction" label a ground of its own, except under forced colours', () => {
        render(<GlutenLevelHistory deviceId={DEVICE_ID} />);

        expect(screen.getByText('Reduction')).toHaveClass(
            'bg-screen/70',
            'px-0.5',
            'right-2',
            'forced-colors:bg-transparent'
        );
    });

    it('keeps the fill of the "Before" square under forced colours', () => {
        render(<GlutenLevelHistory deviceId={DEVICE_ID} />);

        // jsdom has no forced colours: the classes that opt the square out of the replacement are what can be read.
        expect(screen.getByText('Before').querySelector('[aria-hidden="true"]')).toHaveClass(
            'forced-colors:forced-color-adjust-none',
            'forced-colors:bg-[CanvasText]/30'
        );
    });

    it('draws both levels round their middle line and the reduction from the divider down', () => {
        const { container } = render(<GlutenLevelHistory deviceId={DEVICE_ID} />);

        tick(0, HIT);
        wait(1000);

        // A second ago is three quarters across; one reading lasts its own 16 ms.
        expect(drawn(container, 'before')).toBe('M625.5 7.0L628.8 7.0L628.8 131.0L625.5 131.0Z');
        expect(drawn(container, 'after')).toBe('M625.5 62.8L628.8 62.8L628.8 75.2L625.5 75.2Z');
        expect(drawn(container, 'reduction-fill')).toBe('M625.5 139L625.5 176.9L628.8 176.9L628.8 139Z');
        expect(drawn(container, 'reduction-line')).toBe('M625.5 176.9L628.8 176.9');
    });

    it('holds a level above the scale at the edge of its half', () => {
        const { container } = render(<GlutenLevelHistory deviceId={DEVICE_ID} />);

        tick(0, { ...HIT, inputDb: 6 });

        expect(drawn(container, 'before')).toBe('M834.0 0.0L834.0 0.0L834.0 138.0L834.0 138.0Z');
    });

    it('draws the same picture from readings at twice the rate', () => {
        const levelAt = (elapsedMs: number): typeof HIT => ({
            inputDb: -6 - 3 * (Math.floor(elapsedMs / 64) % 4),
            outputDb: -12 - 2 * (Math.floor(elapsedMs / 64) % 3),
            grDb: -(Math.floor(elapsedMs / 64) % 5),
        });
        const pictureAt = (everyMs: number): string[] => {
            now = START_MS;
            glutenMeterStore.set({});
            const { container, unmount } = render(<GlutenLevelHistory deviceId={DEVICE_ID} />);
            for (let elapsed = 0; elapsed < 1280; elapsed += everyMs) {
                now = START_MS + elapsed;
                tick(0, levelAt(elapsed));
            }
            now = START_MS + 2000;
            runFrames();
            const result = picture(container);
            unmount();
            return result;
        };

        const slow = pictureAt(16);

        expect(pictureAt(8)).toEqual(slow);
        // The first reading is two seconds old, so it stands half way across.
        expect(slow[3]).toMatch(/^M417\.0 /u);
    });

    it('draws readings a screen frame or a few apart as one stretch', () => {
        const { container } = render(<GlutenLevelHistory deviceId={DEVICE_ID} />);

        tick(0, HIT);
        for (const afterMs of [17, 33, 17, 80, 33]) {
            tick(afterMs, HIT);
        }

        expect(drawn(container, 'reduction-line').match(/M/gu)).toHaveLength(1);
    });

    it('leaves a gap in the readings empty', () => {
        const { container } = render(<GlutenLevelHistory deviceId={DEVICE_ID} />);

        tick(0, HIT);
        tick(1008, HIT);

        expect(drawn(container, 'reduction-line')).toBe('M623.8 176.9L627.2 176.9M834.0 176.9L834.0 176.9');
    });

    it('ignores another device ticking', () => {
        const { container } = render(<GlutenLevelHistory deviceId={DEVICE_ID} />);

        tick(0, HIT);
        for (let count = 0; count < 4; count += 1) {
            tick(48, HIT, OTHER_DEVICE_ID);
        }

        // Our one reading still ends 16 ms after it arrived.
        expect(drawn(container, 'reduction-line')).toBe('M794.0 176.9L797.3 176.9');
    });

    it('scrolls on through silence until it is empty, then rests until new signal', () => {
        const { container } = render(<GlutenLevelHistory deviceId={DEVICE_ID} />);

        tick(0, HIT);
        tick(16, SILENCE);
        wait(2000);
        expect(drawn(container, 'before')).not.toBe('');
        expect(frames.size).toBe(1);

        wait(2200);
        expect(picture(container)).toEqual(EMPTY);
        expect(frames.size).toBe(0);

        now += 16;
        act(() => updateGlutenMeters(DEVICE_ID, SILENCE));
        expect(frames.size).toBe(0);

        tick(16, HIT);
        expect(drawn(container, 'before')).not.toBe('');
        expect(frames.size).toBe(1);
    });

    it('keeps no more than the window however long the signal runs', () => {
        const { container } = render(<GlutenLevelHistory deviceId={DEVICE_ID} />);

        for (let elapsed = 0; elapsed < 10_000; elapsed += 16) {
            tick(16, HIT);
        }

        const points = drawn(container, 'reduction-line').split('L');
        expect(points.length).toBeLessThanOrEqual(260);
        expect(Number(points[0]?.slice(1).split(' ')[0])).toBeLessThanOrEqual(0);
        expect(points.at(-1)).toBe('834.0 176.9');
    });

    it('redraws four times a second instead of scrolling when reduced motion is asked for', () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        preferReducedMotion(true);
        const { container } = render(<GlutenLevelHistory deviceId={DEVICE_ID} />);

        tick(0, HIT);
        vi.advanceTimersByTime(249);
        expect(picture(container)).toEqual(EMPTY);
        expect(frames.size).toBe(0);

        now += 250;
        vi.advanceTimersByTime(1);
        const first = drawn(container, 'reduction-line');
        expect(first).toBe('M781.9 176.9L785.2 176.9');

        now += 249;
        vi.advanceTimersByTime(249);
        expect(drawn(container, 'reduction-line')).toBe(first);

        now += 1;
        vi.advanceTimersByTime(1);
        expect(drawn(container, 'reduction-line')).toBe('M729.8 176.9L733.1 176.9');
    });

    it('keeps the louder level and the deeper reduction of two readings in one point', () => {
        const { container } = render(<GlutenLevelHistory deviceId={DEVICE_ID} />);

        // Each reading holds some of the extremes, so keeping only the first or the last draws something else.
        tick(0, { inputDb: 0, outputDb: -52, grDb: -2 });
        tick(4, { inputDb: -26, outputDb: -26, grDb: -10 });
        tick(4, { inputDb: -26, outputDb: -52, grDb: -2 });
        now = START_MS + 1000;
        runFrames();

        expect(drawn(container, 'before')).toBe('M625.5 7.0L628.8 7.0L628.8 131.0L625.5 131.0Z');
        expect(drawn(container, 'after')).toBe('M625.5 62.8L628.8 62.8L628.8 75.2L625.5 75.2Z');
        expect(drawn(container, 'reduction-line')).toBe('M625.5 176.9L628.8 176.9');
    });

    it('stops its timer when it goes away with reduced motion asked for', () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        preferReducedMotion(true);
        const { unmount } = render(<GlutenLevelHistory deviceId={DEVICE_ID} />);
        tick(0, HIT);
        expect(vi.getTimerCount()).toBe(1);

        unmount();

        expect(vi.getTimerCount()).toBe(0);
    });

    it('changes from frames to four redraws a second, and back, as the setting changes', () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        render(<GlutenLevelHistory deviceId={DEVICE_ID} />);
        tick(0, HIT);
        expect([frames.size, vi.getTimerCount()]).toEqual([1, 0]);

        preferReducedMotion(true);
        wait(16);
        expect([frames.size, vi.getTimerCount()]).toEqual([0, 1]);

        preferReducedMotion(false);
        now += 250;
        vi.advanceTimersByTime(250);
        expect([frames.size, vi.getTimerCount()]).toEqual([1, 0]);
    });

    it('cancels the frame it is waiting for when it goes away', () => {
        const { unmount } = render(<GlutenLevelHistory deviceId={DEVICE_ID} />);
        tick(0, HIT);
        expect(frames.size).toBe(1);

        unmount();
        expect(frames.size).toBe(0);
    });

    it('asks for no frame for a reading that arrives after it has gone', () => {
        // Gone while at rest, so no cancelled frame stands in the way of a new request.
        render(<GlutenLevelHistory deviceId={DEVICE_ID} />).unmount();

        act(() => updateGlutenMeters(DEVICE_ID, HIT));

        expect(frames.size).toBe(0);
    });

    it('starts empty on another device and no longer follows the first', () => {
        const { container, rerender } = render(<GlutenLevelHistory deviceId={DEVICE_ID} />);
        tick(0, HIT);
        expect(drawn(container, 'before')).not.toBe('');

        rerender(<GlutenLevelHistory deviceId={OTHER_DEVICE_ID} />);

        expect(picture(container)).toEqual(EMPTY);
        expect(frames.size).toBe(0);
        act(() => updateGlutenMeters(DEVICE_ID, HIT));
        expect(frames.size).toBe(0);
    });
});
