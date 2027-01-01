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
    defaultValue = [25],
    onPointerDown,
    onPointerMove,
}: {
    look: Look;
    start?: number;
    writes: Write[];
    typedText?: ComponentProps<typeof Slider>['typedText'];
    /** `null` for a slider that nothing resets. */
    defaultValue?: number[] | null;
    onPointerDown?: () => void;
    onPointerMove?: () => void;
}) => {
    const [value, setValue] = useState([start]);
    return (
        <>
            <Slider
                look={look}
                value={value}
                defaultValue={defaultValue ?? undefined}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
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

/** The rail, holding its pointer as the element a touch began on does, so that a heard move would drag. */
const capturedRail = (root: HTMLElement): HTMLElement => {
    const rail = root.querySelector('[data-slot="slider-track"]');
    if (!(rail instanceof HTMLElement)) {
        throw new TypeError('Missing Slider track');
    }
    Object.defineProperties(rail, {
        setPointerCapture: { configurable: true, value: vi.fn() },
        releasePointerCapture: { configurable: true, value: vi.fn() },
        hasPointerCapture: { configurable: true, value: () => true },
    });
    return rail;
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
    it.each(EVERY_LOOK)('only ends typing on the rail of a %s slider, and the next press moves it', (look) => {
        const writes: Write[] = [];
        const pressed = vi.fn();
        render(<HeldSlider look={look} writes={writes} onPointerDown={pressed} />);
        const root = layOutRow();
        const rail = capturedRail(root);
        typeOver(openBox(), '80');

        fireEvent.pointerDown(rail, { pointerId: 1, button: 0, clientX: 60, clientY: 2 });
        fireEvent.pointerMove(rail, { pointerId: 1, buttons: 1, clientX: 90, clientY: 2 });
        fireEvent.pointerUp(rail, { pointerId: 1 });

        expect(writes).toEqual(ONE_EDIT_OF_80);
        expect(pressed).not.toHaveBeenCalled();
        expect(screen.queryByRole('textbox')).toBeNull();
        expect(thumbOf()).toHaveFocus();

        // jsdom gives the cap no width, so a fader's travel runs the whole row here.
        fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: 30, clientY: 2 });
        fireEvent.pointerUp(root, { pointerId: 1 });

        expect(writes).toEqual([...ONE_EDIT_OF_80, ['change', [30]], ['commit', [30]]]);
        expect(pressed).toHaveBeenCalledTimes(1);
    });

    it.each(EVERY_LOOK)('only ends typing on the cap of a %s slider', (look) => {
        const writes: Write[] = [];
        const pressed = vi.fn();
        render(<HeldSlider look={look} writes={writes} onPointerDown={pressed} />);
        layOutRow();
        typeOver(openBox(), '80');

        fireEvent.pointerDown(thumbOf(), { pointerId: 1, button: 0, clientX: 60, clientY: 2 });
        fireEvent.pointerUp(thumbOf(), { pointerId: 1 });

        expect(writes).toEqual(ONE_EDIT_OF_80);
        expect(pressed).not.toHaveBeenCalled();
        expect(thumbOf()).toHaveFocus();
    });

    it.each(EVERY_LOOK)('only ends typing on a modified press of a %s slider with no default', (look) => {
        const writes: Write[] = [];
        render(<HeldSlider look={look} writes={writes} defaultValue={null} />);
        const root = layOutRow();
        typeOver(openBox(), '80');

        fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: 60, clientY: 2, metaKey: true });
        fireEvent.pointerUp(root, { pointerId: 1 });

        expect(writes).toEqual(ONE_EDIT_OF_80);
        expect(screen.queryByRole('textbox')).toBeNull();
        expect(thumbOf()).toHaveFocus();
    });

    it.each([
        { look: 'bar', modifier: 'metaKey' },
        { look: 'bar', modifier: 'ctrlKey' },
        { look: 'fader', modifier: 'metaKey' },
        { look: 'fader', modifier: 'ctrlKey' },
    ] as const)('resets in one commit on a $modifier press on the rail of a $look slider', ({ look, modifier }) => {
        const writes: Write[] = [];
        render(<HeldSlider look={look} writes={writes} />);
        const rail = capturedRail(layOutRow());
        typeOver(openBox(), '80');

        fireEvent.pointerDown(rail, { pointerId: 1, button: 0, [modifier]: true });

        expect(screen.queryByRole('textbox')).toBeNull();
        expect(writes).toEqual([
            ['change', [25]],
            ['commit', [25]],
        ]);
    });

    it.each(EVERY_LOOK)('hears moves again on a %s slider after a release it never saw', (look) => {
        const moved = vi.fn();
        render(<HeldSlider look={look} writes={[]} onPointerMove={moved} />);
        const root = layOutRow();
        openBox();

        fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: 60, clientY: 2 });
        fireEvent.pointerMove(root, { pointerId: 1, buttons: 1, clientX: 70, clientY: 2 });
        expect(moved).not.toHaveBeenCalled();
        fireEvent.pointerMove(root, { pointerId: 1, buttons: 0, clientX: 70, clientY: 2 });

        expect(moved).toHaveBeenCalledTimes(1);
    });

    it.each(['bar', 'fader'] as const)('keeps the typed value on a Mac menu press on a %s thumb', (look) => {
        const platform = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel');
        const writes: Write[] = [];
        render(<HeldSlider look={look} writes={writes} />);
        typeOver(openBox(), '80');

        fireEvent.pointerDown(thumbOf(), { pointerId: 1, button: 0, ctrlKey: true });

        expect(writes).toEqual(ONE_EDIT_OF_80);
        platform.mockRestore();
    });

    it('drops its text on a modified press beside a bipolar slider, where it still resets', () => {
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
        const area = thumbOf().closest('[data-reset-area]');
        if (area === null) {
            throw new TypeError('Missing reset area');
        }
        typeOver(openBox(), '1');

        fireEvent.pointerDown(area, { pointerId: 1, button: 0, ctrlKey: true });

        expect(screen.queryByRole('textbox')).toBeNull();
        expect(onValueCommit.mock.calls).toEqual([[0]]);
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

/** A slider a press elsewhere takes away, or points at another target, before focus would move. */
const SliderBesideALane = ({ takes, writes }: { takes: 'away' | 'elsewhere'; writes: string[] }) => {
    const [target, setTarget] = useState<'first' | 'second' | null>('first');
    const pickAnother = (): void => setTarget(takes === 'away' ? null : 'second');
    return (
        <>
            <button type="button" data-testid="lane" onMouseDown={pickAnother} />
            {target === null ? null : (
                <Slider
                    value={[30]}
                    onValueChange={(next) => writes.push(`change ${target} ${next.join()}`)}
                    onValueCommit={(next) => writes.push(`commit ${target} ${next.join()}`)}
                    aria-label="Level"
                />
            )}
        </>
    );
};

describe('a press outside the slider while its box is open', () => {
    it.each(['away', 'elsewhere'] as const)(
        'writes the number once to the old target when the press takes the slider %s',
        (takes) => {
            const writes: string[] = [];
            render(<SliderBesideALane takes={takes} writes={writes} />);
            typeOver(openBox(), '50');

            fireEvent.pointerDown(screen.getByTestId('lane'), { pointerId: 1, button: 0 });
            fireEvent.mouseDown(screen.getByTestId('lane'));

            expect(writes).toEqual(['change first 50', 'commit first 50']);
            expect(screen.queryByRole('textbox')).toBeNull();
        }
    );

    it.each([
        { press: 'a right-button press', button: 2, prevented: false },
        { press: 'a press whose default is prevented', button: 0, prevented: true },
    ])('takes the number on $press', ({ button, prevented }) => {
        const writes: Write[] = [];
        render(
            <>
                <button
                    type="button"
                    data-testid="canvas"
                    onPointerDown={(event) => {
                        if (prevented) {
                            event.preventDefault();
                        }
                    }}
                />
                <HeldSlider look="cap" writes={writes} />
            </>
        );
        typeOver(openBox(), '80');

        fireEvent.pointerDown(screen.getByTestId('canvas'), { pointerId: 1, button });

        expect(writes).toEqual(ONE_EDIT_OF_80);
        expect(screen.queryByRole('textbox')).toBeNull();
    });
});

describe('a slider disabled while its box is open', () => {
    it.each(EVERY_LOOK)('closes its box and takes no typed value when disabled on a %s slider', (look) => {
        const onValueChange = vi.fn();
        const onValueCommit = vi.fn();
        const slider = (disabled: boolean) => (
            <Slider
                look={look}
                disabled={disabled}
                value={[30]}
                onValueChange={onValueChange}
                onValueCommit={onValueCommit}
                aria-label="Level"
            />
        );
        const view = render(slider(false));
        typeOver(openBox(), '80');

        view.rerender(slider(true));
        expect(screen.queryByRole('textbox')).toBeNull();
        expect(onValueChange).not.toHaveBeenCalled();
        expect(onValueCommit).not.toHaveBeenCalled();

        view.rerender(slider(false));
        expect(screen.queryByRole('textbox')).toBeNull();
    });

    it.each(EVERY_LOOK)(
        'closes its box and takes no typed value when a %s slider enters a disabled fieldset',
        async (look) => {
            const onValueChange = vi.fn();
            const onValueCommit = vi.fn();
            const slider = (disabled: boolean) => (
                <fieldset disabled={disabled}>
                    <Slider
                        look={look}
                        value={[30]}
                        onValueChange={onValueChange}
                        onValueCommit={onValueCommit}
                        aria-label="Level"
                    />
                </fieldset>
            );
            const view = render(slider(false));
            typeOver(openBox(), '80');

            view.rerender(slider(true));
            await vi.waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
            expect(onValueChange).not.toHaveBeenCalled();
            expect(onValueCommit).not.toHaveBeenCalled();

            view.rerender(slider(false));
            await vi.waitFor(() => expect(thumbOf()).not.toHaveAttribute('data-disabled'));
            expect(screen.queryByRole('textbox')).toBeNull();
        }
    );

    it.each(EVERY_LOOK)(
        'refuses to commit on Enter from an open box before a disabled fieldset updates a %s slider',
        (look) => {
            const onValueChange = vi.fn();
            const onValueCommit = vi.fn();
            const { container } = render(
                <fieldset>
                    <Slider
                        look={look}
                        value={[30]}
                        defaultValue={[25]}
                        onValueChange={onValueChange}
                        onValueCommit={onValueCommit}
                        aria-label="Level"
                    />
                </fieldset>
            );
            const fieldset = container.querySelector('fieldset');
            if (!(fieldset instanceof HTMLFieldSetElement)) {
                throw new TypeError('Missing fieldset');
            }
            const box = openBox();
            typeOver(box, '80');

            fieldset.disabled = true;
            fireEvent.keyDown(box, { key: 'Enter' });

            expect(onValueChange).not.toHaveBeenCalled();
            expect(onValueCommit).not.toHaveBeenCalled();
            expect(screen.queryByRole('textbox')).toBeNull();
        }
    );

    it.each(EVERY_LOOK)(
        'refuses to commit on blur from an open box before a disabled fieldset updates a %s slider',
        (look) => {
            const onValueChange = vi.fn();
            const onValueCommit = vi.fn();
            const { container } = render(
                <>
                    <fieldset>
                        <Slider
                            look={look}
                            value={[30]}
                            defaultValue={[25]}
                            onValueChange={onValueChange}
                            onValueCommit={onValueCommit}
                            aria-label="Level"
                        />
                    </fieldset>
                    <button type="button">Elsewhere</button>
                </>
            );
            const fieldset = container.querySelector('fieldset');
            if (!(fieldset instanceof HTMLFieldSetElement)) {
                throw new TypeError('Missing fieldset');
            }
            typeOver(openBox(), '80');

            fieldset.disabled = true;
            act(() => screen.getByRole('button', { name: 'Elsewhere' }).focus());

            expect(onValueChange).not.toHaveBeenCalled();
            expect(onValueCommit).not.toHaveBeenCalled();
            expect(screen.queryByRole('textbox')).toBeNull();
        }
    );

    it('refuses a modified reset press on an open cap slider before a disabled fieldset updates it', () => {
        const onValueChange = vi.fn();
        const onValueCommit = vi.fn();
        const { container } = render(
            <fieldset>
                <Slider
                    value={[30]}
                    defaultValue={[25]}
                    onValueChange={onValueChange}
                    onValueCommit={onValueCommit}
                    aria-label="Level"
                />
            </fieldset>
        );
        const fieldset = container.querySelector('fieldset');
        if (!(fieldset instanceof HTMLFieldSetElement)) {
            throw new TypeError('Missing fieldset');
        }
        typeOver(openBox(), '80');

        fieldset.disabled = true;
        fireEvent.pointerDown(thumbOf(), { pointerId: 1, button: 0, metaKey: true });

        expect(onValueChange).not.toHaveBeenCalled();
        expect(onValueCommit).not.toHaveBeenCalled();
        expect(screen.queryByRole('textbox')).toBeNull();
    });

    it('allows typing in a disabled fieldset first legend, and refuses a second legend', () => {
        const firstChanges = vi.fn();
        const firstCommits = vi.fn();
        const secondChanges = vi.fn();
        const secondCommits = vi.fn();
        render(
            <fieldset disabled>
                <legend>
                    <Slider
                        value={[30]}
                        onValueChange={firstChanges}
                        onValueCommit={firstCommits}
                        aria-label="First"
                    />
                </legend>
                <legend>
                    <Slider
                        value={[30]}
                        onValueChange={secondChanges}
                        onValueCommit={secondCommits}
                        aria-label="Second"
                    />
                </legend>
            </fieldset>
        );

        fireEvent.doubleClick(screen.getByRole('slider', { name: 'Second' }));
        expect(screen.queryByRole('textbox')).toBeNull();
        expect(secondChanges).not.toHaveBeenCalled();
        expect(secondCommits).not.toHaveBeenCalled();

        fireEvent.doubleClick(screen.getByRole('slider', { name: 'First' }));
        const box = screen.getByRole('textbox', { name: 'First' });
        fireEvent.change(box, { target: { value: '80' } });
        fireEvent.keyDown(box, { key: 'Enter' });

        expect(firstChanges).toHaveBeenCalledExactlyOnceWith([80]);
        expect(firstCommits).toHaveBeenCalledExactlyOnceWith([80]);
        expect(screen.queryByRole('textbox')).toBeNull();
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
