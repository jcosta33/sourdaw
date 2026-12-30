/**
 * The filter picture: what it hands to the drawing, what it says in each of the filter's three states, when it
 * draws again, and what a drag on it writes.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isDragGestureActive } from '#/utils/UI/activeDragGesture';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { fermenterFilterResponse } from '../../../models/FermenterFilterResponse';
import { drawFilterCurve, filterAxisFrequency, type FilterPicture } from '../../renderers/drawFilterCurve';
import { FilterDisplay } from '../FilterDisplay';

vi.mock('../../renderers/drawFilterCurve', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../renderers/drawFilterCurve')>();
    return { ...actual, drawFilterCurve: vi.fn() };
});

/** The picture's size and surroundings, which jsdom does not have. */
const surroundings = {
    width: 500,
    height: 200,
    onScreen: true,
    forcedColors: false,
    resizeObservers: new Set<() => void>(),
};

class ResizeObserverStub {
    constructor(private readonly callback: () => void) {}
    observe(): void {
        surroundings.resizeObservers.add(this.callback);
    }
    unobserve(): void {}
    disconnect(): void {
        surroundings.resizeObservers.delete(this.callback);
    }
}

class IntersectionObserverStub {
    constructor(private readonly callback: (entries: { isIntersecting: boolean }[]) => void) {}
    observe(): void {
        this.callback([{ isIntersecting: surroundings.onScreen }]);
    }
    disconnect(): void {}
}

function nextFrame(): void {
    act(() => {
        vi.advanceTimersByTime(16);
    });
}

const pictures = (): FilterPicture[] => vi.mocked(drawFilterCurve).mock.calls.map(([, picture]) => picture);

function lastPicture(): FilterPicture {
    const picture = pictures().at(-1);
    if (!picture) {
        throw new Error('nothing was drawn');
    }
    return picture;
}

type Values = { model?: number; mode?: number; cutoff?: number; resonance?: number };

/** What the store holds, which follows each write while the rendered props stay as they were. */
const stored = { filterCutoff: 0, filterResonance: 0 };
const onCutoffChange = vi.fn((cutoff: number) => {
    stored.filterCutoff = cutoff;
});
const onResonanceChange = vi.fn((resonance: number) => {
    stored.filterResonance = resonance;
});

function display({ model = 0, mode = 0, cutoff = 1000, resonance = 1 }: Values = {}) {
    Object.assign(stored, { filterCutoff: cutoff, filterResonance: resonance });
    return (
        <FilterDisplay
            model={model}
            mode={mode}
            cutoff={cutoff}
            resonance={resonance}
            onCutoffChange={onCutoffChange}
            onResonanceChange={onResonanceChange}
            readPatchValue={(key) => (key === 'filterCutoff' ? stored.filterCutoff : stored.filterResonance)}
        />
    );
}

function renderDisplay(values: Values = {}) {
    const view = render(display(values));
    nextFrame();
    return view;
}

/** The levels the models give at one frequency for each column of a picture of this width. */
function levelsOf(values: Required<Values>, width: number) {
    const columns = Array.from({ length: width + 1 }, (_, column) => filterAxisFrequency(column / width));
    return fermenterFilterResponse(
        {
            filterModel: values.model,
            filterMode: values.mode,
            filterCutoff: values.cutoff,
            filterResonance: values.resonance,
        },
        columns
    );
}

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    Object.assign(surroundings, { width: 500, height: 200, onScreen: true, forcedColors: false });
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(() => surroundings.width);
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(() => surroundings.height);
    vi.stubGlobal('ResizeObserver', ResizeObserverStub);
    vi.stubGlobal('IntersectionObserver', IntersectionObserverStub);
    vi.stubGlobal('matchMedia', (query: string) => ({
        media: query,
        matches: query === '(forced-colors: active)' && surroundings.forcedColors,
        addEventListener: () => {},
        removeEventListener: () => {},
    }));
    resetResolvedTokenCache();
    vi.mocked(drawFilterCurve).mockClear();
    onCutoffChange.mockClear();
    onResonanceChange.mockClear();
});

afterEach(() => {
    cleanup();
    resetResolvedTokenCache();
    document.documentElement.removeAttribute('style');
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('FilterDisplay in the three states', () => {
    it('draws the response and names it', () => {
        renderDisplay({ model: 1, resonance: 0.5 });
        const expected = levelsOf({ model: 1, mode: 0, cutoff: 1000, resonance: 0.5 }, 500);

        expect(expected.kind).toBe('response');
        expect(lastPicture().levels).toEqual(expected.kind === 'noCurve' ? null : expected.levels);
        expect(screen.getByRole('img')).toHaveAccessibleName('Filter response, Moog, cutoff 1.0 kHz, resonance 0.5');
        expect(screen.queryByText('Self-oscillating')).not.toBeInTheDocument();
    });

    it('draws the curve at the edge of ringing and marks it', () => {
        renderDisplay({ model: 1, resonance: 10 });
        const expected = levelsOf({ model: 1, mode: 0, cutoff: 1000, resonance: 10 }, 500);

        expect(expected.kind).toBe('selfOscillating');
        expect(lastPicture().levels).toEqual(expected.kind === 'noCurve' ? null : expected.levels);
        expect(screen.getByRole('img')).toHaveAccessibleName(
            'Filter response, Moog, cutoff 1.0 kHz, resonance 10.0, Self-oscillating'
        );
        expect(screen.getByText('Self-oscillating')).toBeInTheDocument();
    });

    it('draws no curve where there is none, with the dot on the 0 dB line', () => {
        renderDisplay({ model: 2, cutoff: 15_000 });

        expect(lastPicture().levels).toBeNull();
        expect(lastPicture().dot!.level).toBe(0);
        expect(screen.getByText('Self-oscillating')).toBeInTheDocument();
        expect(screen.getByRole('img')).toHaveAccessibleName(/, Self-oscillating$/u);
    });

    it('stands the dot on the curve at the cutoff', () => {
        renderDisplay({ resonance: 4 });

        // A state variable low pass is as loud at its cutoff as its resonance says: 20 log10(4) dB.
        expect(lastPicture().dot!.level).toBeCloseTo(12.04, 1);
        expect(lastPicture().dot!.share).toBeCloseTo(Math.log(50) / Math.log(1000), 6);
    });

    it('keeps the drawing 1px free of the display’s edge', () => {
        renderDisplay();

        expect(screen.getByRole('img')).toHaveClass('[clip-path:inset(1px)]');
    });

    it('names the type where the model has one', () => {
        renderDisplay({ model: 5, mode: 1 });

        expect(screen.getByText('Low notch')).toBeInTheDocument();
        expect(screen.getByRole('img')).toHaveAccessibleName(
            'Filter response, SEM, Low notch, cutoff 1.0 kHz, resonance 1.0'
        );
    });
});

describe('FilterDisplay repaints', () => {
    it('for a changed value, and not for the same values again', () => {
        const view = renderDisplay();
        vi.mocked(drawFilterCurve).mockClear();

        view.rerender(display());
        nextFrame();
        expect(drawFilterCurve).not.toHaveBeenCalled();

        view.rerender(display({ cutoff: 2000 }));
        nextFrame();
        expect(drawFilterCurve).toHaveBeenCalledTimes(1);
    });

    it('for a changed size, and not for a report of the same size', () => {
        renderDisplay();
        vi.mocked(drawFilterCurve).mockClear();
        const report = () => {
            for (const callback of surroundings.resizeObservers) {
                callback();
            }
            nextFrame();
        };

        report();
        expect(drawFilterCurve).not.toHaveBeenCalled();

        surroundings.width = 640;
        report();
        expect(lastPicture().width).toBe(640);
    });

    it('for a changed theme colour', async () => {
        renderDisplay();
        vi.mocked(drawFilterCurve).mockClear();

        await act(async () => {
            document.documentElement.style.setProperty('--color-device-fermenter', '#123456');
        });
        nextFrame();

        expect(lastPicture().stroke).toBe('#123456');
    });

    it('in system colours without a fill under forced colours', () => {
        surroundings.forcedColors = true;
        renderDisplay();

        expect(lastPicture()).toMatchObject({ stroke: 'CanvasText', grid: 'GrayText', fill: false });
    });

    it('not at all while it cannot be seen', () => {
        surroundings.onScreen = false;
        renderDisplay();

        expect(drawFilterCurve).not.toHaveBeenCalled();
    });
});

/** A pointer press on a 500 by 200 picture, at its middle. */
function press(button = 0): HTMLElement {
    const picture = screen.getByRole('img');
    picture.getBoundingClientRect = () => new DOMRect(0, 0, 500, 200);
    fireEvent.pointerDown(picture, { clientX: 250, clientY: 100, pointerId: 1, button });
    return picture;
}

const moveTo = (picture: HTMLElement, clientX: number, clientY: number) =>
    fireEvent.pointerMove(picture, { clientX, clientY, pointerId: 1 });

describe('FilterDisplay drag', () => {
    it('writes nothing at the press or for a pointer that has not moved', () => {
        renderDisplay();
        const picture = press();
        moveTo(picture, 250, 100);
        fireEvent.pointerUp(picture, { clientX: 250, clientY: 100, pointerId: 1 });

        expect(onCutoffChange).not.toHaveBeenCalled();
        expect(onResonanceChange).not.toHaveBeenCalled();
    });

    it('counts each direction from the held value and writes only that one', () => {
        renderDisplay();
        const picture = press();

        // A tenth of the width: a tenth of the three decades from 20 Hz to 20 kHz.
        moveTo(picture, 300, 100);
        expect(onCutoffChange).toHaveBeenLastCalledWith(1995);
        expect(onResonanceChange).not.toHaveBeenCalled();

        // Back across, and a tenth of the height up.
        moveTo(picture, 250, 80);
        expect(onCutoffChange).toHaveBeenLastCalledWith(1000);
        expect(onResonanceChange).toHaveBeenLastCalledWith(3);
    });

    it.each([
        ['bottom left', -2000, 2000, 20, 0.5],
        ['top right', 2000, -2000, 20_000, 20],
    ])('is held to the knobs’ ranges past the %s corner', (_corner, x, y, cutoff, resonance) => {
        renderDisplay();
        moveTo(press(), x, y);

        expect(onCutoffChange).toHaveBeenLastCalledWith(cutoff);
        expect(onResonanceChange).toHaveBeenLastCalledWith(resonance);
    });

    it('keeps what it wrote on release, and lets go of Escape', () => {
        renderDisplay();
        const picture = press();
        fireEvent.pointerUp(picture, { clientX: 300, clientY: 100, pointerId: 1 });
        fireEvent.lostPointerCapture(picture, { pointerId: 1 });
        moveTo(picture, 400, 100);

        expect(onCutoffChange.mock.calls).toEqual([[1995]]);
        expect(isDragGestureActive()).toBe(false);
    });

    it.each([
        ['Escape', () => fireEvent.keyDown(window, { key: 'Escape' })],
        ['a cancelled pointer', (picture: HTMLElement) => fireEvent.pointerCancel(picture, { pointerId: 1 })],
        ['a lost capture', (picture: HTMLElement) => fireEvent.lostPointerCapture(picture, { pointerId: 1 })],
    ])('puts the held values back on %s', (_how, end) => {
        renderDisplay();
        const picture = press();
        moveTo(picture, 300, 80);

        end(picture);
        moveTo(picture, 400, 50);

        expect(onCutoffChange.mock.calls).toEqual([[1995], [1000]]);
        expect(onResonanceChange.mock.calls).toEqual([[3], [1]]);
        expect(isDragGestureActive()).toBe(false);
    });

    it('puts a value back that the store bounded when it was written', () => {
        renderDisplay();
        onCutoffChange.mockImplementationOnce(() => {
            stored.filterCutoff = 1500;
        });
        moveTo(press(), 300, 100);

        fireEvent.keyDown(window, { key: 'Escape' });

        expect(onCutoffChange.mock.calls).toEqual([[1995], [1000]]);
    });

    it('writes nothing more when the picture goes away, and lets go of Escape', () => {
        const view = renderDisplay();
        const picture = press();
        moveTo(picture, 300, 100);

        view.unmount();
        fireEvent.lostPointerCapture(picture, { pointerId: 1 });
        fireEvent.keyDown(window, { key: 'Escape' });

        expect(onCutoffChange.mock.calls).toEqual([[1995]]);
        expect(onResonanceChange).not.toHaveBeenCalled();
        expect(isDragGestureActive()).toBe(false);
    });

    it('does not start on another button', () => {
        renderDisplay();
        moveTo(press(2), 300, 80);

        expect(onCutoffChange).not.toHaveBeenCalled();
        expect(isDragGestureActive()).toBe(false);
    });
});
