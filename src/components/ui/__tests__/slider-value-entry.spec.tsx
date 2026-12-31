import { type ComponentProps, useState } from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { utilityBody } from '#/styles/testing/controlSurfaces';

import { BipolarSlider } from '../bipolar-slider';
import { Slider } from '../slider';

const EVERY_LOOK = ['cap', 'bar', 'fader'] as const;

type Look = (typeof EVERY_LOOK)[number];
type Write = [string, number[]];

const HeldSlider = ({
    look,
    start = 30,
    writes,
    typedText,
}: {
    look: Look;
    start?: number;
    writes: Write[];
    typedText?: ComponentProps<typeof Slider>['typedText'];
}) => {
    const [value, setValue] = useState([start]);
    return (
        <>
            <Slider
                look={look}
                value={value}
                defaultValue={[25]}
                onValueChange={(next) => {
                    writes.push(['change', next]);
                    setValue(next);
                }}
                onValueCommit={(next) => writes.push(['commit', next])}
                typedText={typedText}
                aria-label="Level"
            />
            <button type="button">Elsewhere</button>
        </>
    );
};

const thumbOf = (): HTMLElement => screen.getByRole('slider', { name: 'Level' });

const openBox = (): HTMLInputElement => {
    fireEvent.doubleClick(thumbOf());
    const box = screen.getByRole('textbox');
    if (!(box instanceof HTMLInputElement)) {
        throw new TypeError('The typed-value box is not an input');
    }
    return box;
};

/** Types as a browser does: the text replaces whatever the box has selected. */
const typeOver = (box: HTMLInputElement, typed: string): void => {
    const start = box.selectionStart ?? box.value.length;
    const end = box.selectionEnd ?? box.value.length;
    fireEvent.change(box, { target: { value: `${box.value.slice(0, start)}${typed}${box.value.slice(end)}` } });
};

/** jsdom lays nothing out and holds no pointer, so the row gets a box 100px wide and the capture. */
const layOutRow = (): HTMLElement => {
    const root = thumbOf().closest('[data-slot="slider"]');
    if (!(root instanceof HTMLElement)) {
        throw new TypeError('Missing Slider root');
    }
    let held = false;
    Object.defineProperties(root, {
        setPointerCapture: { configurable: true, value: () => (held = true) },
        releasePointerCapture: { configurable: true, value: () => (held = false) },
        hasPointerCapture: { configurable: true, value: () => held },
    });
    vi.spyOn(root, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 26));
    return root;
};

const ONE_EDIT_OF_80: Write[] = [
    ['change', [80]],
    ['commit', [80]],
];

describe.each(EVERY_LOOK)('the typed-value box of a %s slider', (look) => {
    it('opens with its whole text selected, and selects it again when reopened', () => {
        render(<HeldSlider look={look} writes={[]} />);
        const box = openBox();
        expect([box.selectionStart, box.selectionEnd]).toEqual([0, 2]);

        box.setSelectionRange(2, 2);
        fireEvent.doubleClick(thumbOf());

        expect([box.selectionStart, box.selectionEnd]).toEqual([0, 2]);
    });

    it('carries the name of its slider', () => {
        render(<HeldSlider look={look} writes={[]} />);
        openBox();

        expect(screen.getByRole('textbox', { name: 'Level' })).toBeInTheDocument();
    });

    it.each([
        {
            ending: 'Enter',
            end: (box: HTMLElement) => fireEvent.keyDown(box, { key: 'Enter' }),
            focused: () => thumbOf(),
        },
        {
            ending: 'a move to the next control',
            end: () => act(() => screen.getByRole('button', { name: 'Elsewhere' }).focus()),
            focused: () => screen.getByRole('button', { name: 'Elsewhere' }),
        },
        {
            ending: 'a move back to the thumb',
            end: () => act(() => thumbOf().focus()),
            focused: () => thumbOf(),
        },
        {
            ending: 'a press on nothing focusable',
            end: (box: HTMLElement) => act(() => box.blur()),
            focused: () => document.body,
        },
    ])('writes what was typed over its text once, on $ending', ({ end, focused }) => {
        const writes: Write[] = [];
        render(<HeldSlider look={look} writes={writes} />);
        const box = openBox();
        typeOver(box, '80');

        end(box);

        expect(writes).toEqual(ONE_EDIT_OF_80);
        expect(screen.queryByRole('textbox')).toBeNull();
        expect(focused()).toHaveFocus();
    });

    it('writes nothing on Escape, and hands focus back', () => {
        const writes: Write[] = [];
        render(<HeldSlider look={look} writes={writes} />);
        const box = openBox();
        typeOver(box, '80');

        fireEvent.keyDown(box, { key: 'Escape' });

        expect(writes).toEqual([]);
        expect(thumbOf()).toHaveFocus();
    });

    it.each([
        { ending: 'Enter', end: (box: HTMLElement) => fireEvent.keyDown(box, { key: 'Enter' }) },
        { ending: 'leaving', end: (box: HTMLElement) => act(() => box.blur()) },
    ])('does not write the rounding of a text left as it opened, on $ending', ({ end }) => {
        const writes: Write[] = [];
        render(
            <HeldSlider
                look={look}
                start={30.4}
                writes={writes}
                typedText={{ print: (value) => value.toFixed(0), read: Number }}
            />
        );
        const box = openBox();

        end(box);

        expect(writes).toEqual([]);
        expect(screen.queryByRole('textbox')).toBeNull();
    });

    it('stays open with its text when the window loses focus', () => {
        const writes: Write[] = [];
        render(<HeldSlider look={look} writes={writes} />);
        const box = openBox();
        typeOver(box, '80');

        fireEvent.blur(box);

        expect(screen.getByRole('textbox')).toHaveValue('80');
        expect(writes).toEqual([]);
    });

    it.each(['metaKey', 'ctrlKey'])('drops its text on a %s press that resets', (modifier) => {
        const writes: Write[] = [];
        render(<HeldSlider look={look} writes={writes} />);
        typeOver(openBox(), '80');

        fireEvent.pointerDown(thumbOf(), { pointerId: 1, button: 0, [modifier]: true });

        expect(screen.queryByRole('textbox')).toBeNull();
        expect(thumbOf()).toHaveFocus();
        expect(writes).toEqual([
            ['change', [25]],
            ['commit', [25]],
        ]);
    });

    it.each(['metaKey', 'ctrlKey'])('does not open on a %s double click', (modifier) => {
        render(<Slider look={look} value={[30]} onValueChange={vi.fn()} aria-label="Level" />);

        fireEvent.doubleClick(thumbOf(), { [modifier]: true });

        expect(screen.queryByRole('textbox')).toBeNull();
    });
});

describe('a press on the slider while its box is open', () => {
    it.each(EVERY_LOOK)('takes the typed value first on a %s slider, so the pressed value is last', (look) => {
        const writes: Write[] = [];
        render(<HeldSlider look={look} writes={writes} />);
        const root = layOutRow();
        // jsdom gives the cap no width, so a fader's travel runs the whole row here.
        typeOver(openBox(), '80');

        // Pressed where the value was before typing: only a slider that already shows 80 moves back.
        fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: 30, clientY: 2 });
        fireEvent.pointerUp(root, { pointerId: 1 });

        expect(writes).toEqual([...ONE_EDIT_OF_80, ['change', [30]], ['commit', [30]]]);
        expect(screen.queryByRole('textbox')).toBeNull();
    });

    it('drops its text when a bipolar slider resets', () => {
        const onValueCommit = vi.fn();
        render(
            <BipolarSlider
                value={0.5}
                onValueChange={vi.fn()}
                onValueCommit={onValueCommit}
                min={-1}
                max={1}
                aria-label="Level"
            />
        );
        typeOver(openBox(), '10');

        fireEvent.pointerDown(thumbOf(), { pointerId: 1, button: 0, metaKey: true });

        expect(screen.queryByRole('textbox')).toBeNull();
        expect(onValueCommit.mock.calls).toEqual([[0]]);
    });
});

describe('a slider disabled while its box is open', () => {
    it('takes no typed value on a cap slider', () => {
        const onValueCommit = vi.fn();
        const slider = (disabled: boolean) => (
            <Slider
                disabled={disabled}
                value={[30]}
                onValueChange={vi.fn()}
                onValueCommit={onValueCommit}
                aria-label="Level"
            />
        );
        const view = render(slider(false));
        const box = openBox();
        typeOver(box, '80');

        view.rerender(slider(true));
        fireEvent.keyDown(box, { key: 'Enter' });

        expect(onValueCommit).not.toHaveBeenCalled();
    });
});

describe('a disabled lying fader cap', () => {
    it("veils its shading with half the panel's ground, beneath its line and without opacity", () => {
        render(<Slider look="fader" disabled value={[30]} aria-label="Level" />);
        const cap = thumbOf().querySelector('span');

        expect(cap).toHaveClass(
            'group-data-[disabled]/thumb:[--fader-veil:color-mix(in_srgb,var(--color-bg-panel)_50%,transparent)]'
        );
        expect(cap?.className).not.toContain('opacity');
        expect(utilityBody('daw-fader-cap-lying')).toMatch(
            /transparent 0\s*\),\s*linear-gradient\(var\(--fader-veil, transparent\), var\(--fader-veil, transparent\)\),/u
        );
    });
});
