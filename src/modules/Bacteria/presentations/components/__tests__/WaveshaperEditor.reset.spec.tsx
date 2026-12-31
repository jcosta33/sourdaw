import { type ComponentProps } from 'react';

import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { WaveshaperEditor } from '../WaveshaperEditor';

// The screen is 110 by 110 and its plot 5px inside it, so the start handles stand at (65.5, 105) and (44.5, 5).
const START = { x1: 0.21, y1: -1, x2: -0.21, y2: 1 };
const ON_FIRST_HANDLE = { clientX: 65.5, clientY: 105, pointerId: 1 };
const CENTRE = { clientX: 55, clientY: 55, pointerId: 1 };

type EditorProps = ComponentProps<typeof WaveshaperEditor>;

function renderEditor(overrides: Partial<EditorProps> = {}) {
    const onCurveChange = vi.fn<EditorProps['onCurveChange']>();
    const onReset = vi.fn<EditorProps['onReset']>();
    render(
        <WaveshaperEditor curve={START} drawn onCurveChange={onCurveChange} onReset={onReset} {...overrides} />
    );
    return { onCurveChange, onReset };
}

function mockScreen(): HTMLElement {
    const element = screen
        .getByRole('img', { name: 'Drive transfer curve' })
        .closest<HTMLElement>('[data-slot="shape-screen"]');
    if (!element) {
        throw new TypeError('expected the drawing to stand on a screen');
    }
    element.getBoundingClientRect = () => new DOMRect(0, 0, 110, 110);
    return element;
}

function shownPath(): string {
    return mockScreen().querySelector('[data-slot="shape-curve"]')?.getAttribute('d') ?? '';
}

function handle(name: 'First handle' | 'Second handle'): HTMLElement {
    return within(screen.getByRole('group', { name: 'Drive curve' })).getByRole('slider', { name });
}

function press(surface: HTMLElement): void {
    fireEvent.pointerDown(surface, ON_FIRST_HANDLE);
    fireEvent.pointerUp(surface, ON_FIRST_HANDLE);
}

function drag(surface: HTMLElement): void {
    fireEvent.pointerDown(surface, ON_FIRST_HANDLE);
    fireEvent.pointerMove(surface, CENTRE);
    fireEvent.pointerUp(surface, CENTRE);
}

describe('WaveshaperEditor — before a curve is drawn', () => {
    it('draws the soft clip over input levels up to 2.5, with the handles at their start', () => {
        renderEditor({ drawn: false });

        const points = shownPath()
            .slice(1)
            .split('L')
            .map((point) => point.split(' ').map(Number));

        expect(points).toHaveLength(101);
        // Across the screen in percent, and down it: the middle is silence, the right edge an input of 2.5.
        for (const [index, across, level] of [
            [50, 50, 0],
            [70, 70, 1],
            [100, 100, 2.5],
        ] as const) {
            expect(points[index]?.[0]).toBeCloseTo(across);
            expect(points[index]?.[1]).toBeCloseTo((1 - Math.tanh(level)) * 50);
        }
        expect(handle('First handle')).toHaveAttribute('aria-valuetext', 'Input 21%, output -100%');
        expect(handle('Second handle')).toHaveAttribute('aria-valuetext', 'Input -21%, output 100%');
    });

    it('dashes the line where the level out equals the level in, from 30% to 70% across', () => {
        renderEditor({ drawn: false });

        const dashed = mockScreen().querySelector('path[stroke-dasharray]')?.getAttribute('d') ?? '';
        const ends = dashed.slice(1).split(/[L ]/).map(Number);

        expect(ends.map((value) => Math.round(value * 1000) / 1000)).toEqual([30, 100, 70, 0]);
    });

    it('keeps the soft clip through a press, and shows the curve from the first movement of a drag', () => {
        renderEditor({ drawn: false });
        const surface = mockScreen();
        const softClip = shownPath();

        fireEvent.pointerDown(surface, ON_FIRST_HANDLE);
        expect(shownPath()).toBe(softClip);
        fireEvent.pointerMove(surface, CENTRE);

        expect(shownPath()).toMatch(/^M0 100C50 50 /);
    });

    it('shows the curve from the first arrow press', () => {
        renderEditor({ drawn: false });

        fireEvent.keyDown(handle('First handle'), { key: 'ArrowLeft' });

        expect(shownPath()).toMatch(/^M0 100C/);
    });

    it('has nothing to reset by double-click or key, and still takes the key', () => {
        const { onCurveChange, onReset } = renderEditor({ drawn: false });
        const surface = mockScreen();

        press(surface);
        press(surface);
        fireEvent.doubleClick(surface);
        // False means the event was marked as taken.
        expect(fireEvent.keyDown(handle('First handle'), { key: 'Delete' })).toBe(false);
        expect(fireEvent.keyDown(handle('First handle'), { key: 'Backspace' })).toBe(false);

        expect(onReset).not.toHaveBeenCalled();
        expect(onCurveChange).not.toHaveBeenCalled();
    });
});

describe('WaveshaperEditor — reset', () => {
    it('resets once for a double-click exactly on a handle, and changes no curve', () => {
        const { onCurveChange, onReset } = renderEditor();
        const surface = mockScreen();

        press(surface);
        press(surface);
        fireEvent.doubleClick(surface);

        expect(onReset).toHaveBeenCalledOnce();
        expect(onCurveChange).not.toHaveBeenCalled();
    });

    it('takes presses that wobble by 2px as a double-click, which resets and saves nothing', () => {
        const { onCurveChange, onReset } = renderEditor();
        const surface = mockScreen();
        const wobble = () => {
            fireEvent.pointerDown(surface, ON_FIRST_HANDLE);
            fireEvent.pointerMove(surface, { ...ON_FIRST_HANDLE, clientX: 67.5 });
            fireEvent.pointerUp(surface, { ...ON_FIRST_HANDLE, clientX: 67.5 });
        };

        wobble();
        wobble();
        fireEvent.doubleClick(surface);

        expect(onReset).toHaveBeenCalledOnce();
        expect(onCurveChange).not.toHaveBeenCalled();
    });

    it('saves a drag that comes back to within the threshold where it was released', () => {
        const { onCurveChange } = renderEditor();
        const surface = mockScreen();
        const nearPress = { ...ON_FIRST_HANDLE, clientX: 66.5 };

        fireEvent.pointerDown(surface, ON_FIRST_HANDLE);
        fireEvent.pointerMove(surface, CENTRE);
        fireEvent.pointerMove(surface, nearPress);
        fireEvent.pointerUp(surface, nearPress);

        expect(onCurveChange).toHaveBeenCalledOnce();
        expect(onCurveChange.mock.calls[0]?.[0].x1).toBeCloseTo(0.23);
        expect(onCurveChange.mock.calls[0]?.[0].y1).toBeCloseTo(-1);
    });

    it.each([
        ['first', drag, press],
        ['second', press, drag],
    ])('takes a double-click whose %s press drags as the drag it was', (_, first, second) => {
        const { onCurveChange, onReset } = renderEditor();
        const surface = mockScreen();

        first(surface);
        second(surface);
        fireEvent.doubleClick(surface);

        expect(onCurveChange).toHaveBeenCalledOnce();
        expect(onReset).not.toHaveBeenCalled();
    });

    it('resets again by double-click once two presses have followed a drag', () => {
        const { onReset } = renderEditor();
        const surface = mockScreen();

        drag(surface);
        press(surface);
        press(surface);
        fireEvent.doubleClick(surface);

        expect(onReset).toHaveBeenCalledOnce();
    });

    it.each(['Delete', 'Backspace'])('resets once for %s on a handle, however long it is held', (key) => {
        const { onReset } = renderEditor();
        const second = handle('Second handle');

        expect(fireEvent.keyDown(second, { key })).toBe(false);
        expect(fireEvent.keyDown(second, { key, repeat: true })).toBe(false);

        expect(onReset).toHaveBeenCalledOnce();
    });

    it.each(['ctrlKey', 'metaKey', 'altKey'])('takes Delete and Backspace with %s without resetting', (modifier) => {
        const { onReset } = renderEditor();
        const first = handle('First handle');

        expect(fireEvent.keyDown(first, { key: 'Delete', [modifier]: true })).toBe(false);
        expect(fireEvent.keyDown(first, { key: 'Backspace', [modifier]: true })).toBe(false);

        expect(onReset).not.toHaveBeenCalled();
    });

    it('drops a held arrow’s change when Delete resets', () => {
        const { onCurveChange, onReset } = renderEditor();
        const first = handle('First handle');
        fireEvent.keyDown(first, { key: 'ArrowLeft' });

        fireEvent.keyDown(first, { key: 'Delete' });
        fireEvent.keyUp(first, { key: 'ArrowLeft' });
        fireEvent.blur(first);

        expect(onReset).toHaveBeenCalledOnce();
        expect(onCurveChange).not.toHaveBeenCalled();
    });

    it('takes Delete during a pointer drag, and leaves the drag to finish', () => {
        const { onCurveChange, onReset } = renderEditor();
        const surface = mockScreen();
        fireEvent.pointerDown(surface, ON_FIRST_HANDLE);
        fireEvent.pointerMove(surface, CENTRE);

        expect(fireEvent.keyDown(handle('First handle'), { key: 'Delete' })).toBe(false);
        fireEvent.pointerUp(surface, CENTRE);

        expect(onReset).not.toHaveBeenCalled();
        expect(onCurveChange).toHaveBeenCalledOnce();
    });
});
