import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { stylesheetRules } from '#/styles/testing/mainStylesheetRules';

import { type PadState } from '../../../models/ToasterKit';
import { PadMixer } from '../PadMixer';

function makePad(index: number, changes: Partial<PadState> = {}): PadState {
    return {
        id: index,
        name: `P${index}`,
        color: '#9d3c38',
        engineType: 'kick-808',
        chokeGroup: 0,
        midiNote: 36 + index,
        volume: 0.8,
        pan: 0,
        muted: false,
        soloed: false,
        tune: 0,
        decay: 0.5,
        tone: 0.5,
        drive: 0,
        filterCutoff: 20000,
        filterResonance: 1,
        sendReverb: 0,
        sendDelay: 0,
        engineParams: {},
        ...changes,
    };
}

/** A fader 220px high from y 100: the cap's centre runs from 110, full, down to 310, silent. */
function placeFader(name: string): HTMLElement {
    const fader = screen.getByRole('slider', { name: `${name} volume` });
    vi.spyOn(fader, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 30, 220));
    return fader;
}

function capOf(fader: HTMLElement): HTMLElement {
    const cap = fader.querySelector<HTMLElement>('[data-fader-cap]');
    if (!cap) {
        throw new Error('The fader draws no cap');
    }
    return cap;
}

describe('a Toaster mixer strip name', () => {
    it('chooses its own pad when pressed', () => {
        const onSelectPad = vi.fn();
        render(<PadMixer pads={[makePad(0), makePad(1)]} onPadParam={vi.fn()} onSelectPad={onSelectPad} />);

        fireEvent.click(screen.getByRole('button', { name: 'P1' }));

        expect(onSelectPad.mock.calls).toEqual([[1]]);
    });

    it('is a native button in the tab order, so Enter and Space press it', () => {
        render(<PadMixer pads={[makePad(0)]} onPadParam={vi.fn()} onSelectPad={vi.fn()} />);
        const name = screen.getByRole('button', { name: 'P0' });

        name.focus();

        expect(name.tagName).toBe('BUTTON');
        expect(name).not.toHaveAttribute('tabindex');
        expect(name).toHaveFocus();
    });

    it('is pressed on the chosen strip only', () => {
        render(
            <PadMixer pads={[makePad(0), makePad(1)]} selectedIndex={1} onPadParam={vi.fn()} onSelectPad={vi.fn()} />
        );

        expect(screen.getByRole('button', { name: 'P0' })).toHaveAttribute('aria-pressed', 'false');
        expect(screen.getByRole('button', { name: 'P1' })).toHaveAttribute('aria-pressed', 'true');
    });

    it('carries the whole name, as text and as its title', () => {
        render(
            <PadMixer
                pads={[makePad(0, { name: 'Filtered Rattle Extraordinaire' })]}
                onPadParam={vi.fn()}
                onSelectPad={vi.fn()}
            />
        );

        const name = screen.getByRole('button', { name: 'Filtered Rattle Extraordinaire' });

        expect(name).toHaveTextContent('Filtered Rattle Extraordinaire');
        expect(name).toHaveAttribute('title', 'Filtered Rattle Extraordinaire');
    });

    it.each([
        [0, 'C'],
        [-0.25, 'L25'],
        [0.25, 'R25'],
    ])('is described by its pan: %s reads %s', (pan, reading) => {
        render(<PadMixer pads={[makePad(0, { pan })]} onPadParam={vi.fn()} onSelectPad={vi.fn()} />);

        expect(screen.getByRole('button', { name: 'P0' })).toHaveAccessibleDescription(`Pan ${reading}`);
    });
});

describe('a Toaster mixer strip', () => {
    it('shows the volume as a bare number that the slider already says', () => {
        const { container } = render(<PadMixer pads={[makePad(0, { volume: 0.84 })]} onPadParam={vi.fn()} />);

        const number = container.querySelector('[data-strip-volume]');

        expect(number).toHaveTextContent(/^84$/u);
        expect(number).toHaveAttribute('aria-hidden', 'true');
    });

    it.each([
        ['Mute P1', 'muted'],
        ['Solo P1', 'soloed'],
    ])('%s switches its own pad on and off', (label, key) => {
        const onPadParam = vi.fn();
        const off = [makePad(0), makePad(1)];
        const { rerender } = render(<PadMixer pads={off} onPadParam={onPadParam} />);

        fireEvent.click(screen.getByRole('button', { name: label }));
        rerender(<PadMixer pads={[makePad(0), makePad(1, { [key]: true })]} onPadParam={onPadParam} />);
        fireEvent.click(screen.getByRole('button', { name: label }));

        expect(onPadParam.mock.calls).toEqual([
            [1, key, 1],
            [1, key, 0],
        ]);
    });

    it('marks the cap of a muted pad', () => {
        render(<PadMixer pads={[makePad(0, { muted: true }), makePad(1)]} onPadParam={vi.fn()} />);

        expect(capOf(screen.getByRole('slider', { name: 'P0 volume' }))).toHaveAttribute('data-muted');
        expect(capOf(screen.getByRole('slider', { name: 'P1 volume' }))).not.toHaveAttribute('data-muted');
    });
});

describe('dragging a Toaster mixer fader', () => {
    function mount(volume = 0.8) {
        const onPadParam = vi.fn();
        const view = render(<PadMixer pads={[makePad(0, { volume }), makePad(1)]} onPadParam={onPadParam} />);
        return { onPadParam, view, fader: placeFader('P0') };
    }

    it.each([
        ['the top of the travel', 110, 1],
        ['above the travel', 0, 1],
        ['the middle', 210, 0.5],
        ['a quarter of the way down', 160, 0.75],
        ['the foot of the travel', 310, 0],
        ['below the travel', 900, 0],
    ])('puts the volume where a press on the slot lands: %s', (_where, clientY, volume) => {
        const { onPadParam, fader } = mount();

        fireEvent.pointerDown(fader, { clientY });

        expect(onPadParam.mock.calls).toEqual([[0, 'volume', volume]]);
    });

    it('leaves the volume alone on a press on the cap, then moves it from where it was taken', () => {
        const { onPadParam, fader } = mount(0.5);

        // The cap's centre is at 210, and it is taken 6px below that.
        fireEvent.pointerDown(capOf(fader), { clientY: 216 });
        expect(onPadParam).not.toHaveBeenCalled();

        fireEvent.pointerMove(document, { clientY: 166 });
        expect(onPadParam.mock.calls).toEqual([[0, 'volume', 0.75]]);
    });

    it('draws the cap where its centre is that far down the travel', () => {
        const { fader } = mount(0.75);

        // A quarter of the travel, which is the height less the cap's 20px: the DOM keeps it as this sum.
        expect(capOf(fader).style.top).toBe('calc(25% - 5px)');
    });

    it.each([
        ['release', () => fireEvent.pointerUp(document)],
        ['cancel', () => fireEvent.pointerCancel(document)],
        ['the window losing focus', () => fireEvent.blur(window)],
    ])('ends on %s', (_how, end) => {
        const { onPadParam, fader } = mount();
        fireEvent.pointerDown(fader, { clientY: 210 });

        end();
        onPadParam.mockClear();
        fireEvent.pointerMove(document, { clientY: 160 });

        expect(onPadParam).not.toHaveBeenCalled();
    });

    it('ends when the mixer leaves the screen', () => {
        const { onPadParam, view, fader } = mount();
        fireEvent.pointerDown(fader, { clientY: 210 });

        view.unmount();
        onPadParam.mockClear();
        fireEvent.pointerMove(document, { clientY: 160 });

        expect(onPadParam).not.toHaveBeenCalled();
    });

    it.each([
        ['middle', 1],
        ['right', 2],
    ])('takes nothing from a press of the %s button', (_which, button) => {
        const { onPadParam, fader } = mount();

        fireEvent.pointerDown(fader, { button, clientY: 210 });
        fireEvent.pointerMove(document, { clientY: 160 });

        expect(onPadParam).not.toHaveBeenCalled();
    });

    it('carries on through a right press during a drag', () => {
        const { onPadParam, fader } = mount();
        fireEvent.pointerDown(fader, { pointerId: 1, clientY: 210 });
        onPadParam.mockClear();

        fireEvent.pointerDown(fader, { pointerId: 1, button: 2, clientY: 310 });
        fireEvent.pointerMove(document, { pointerId: 1, clientY: 160 });

        expect(onPadParam.mock.calls).toEqual([[0, 'volume', 0.75]]);
    });

    it('takes nothing from a second finger while the first is dragging', () => {
        const { onPadParam, fader } = mount();
        const other = placeFader('P1');
        fireEvent.pointerDown(fader, { pointerId: 1, clientY: 210 });
        onPadParam.mockClear();

        fireEvent.pointerDown(other, { pointerId: 2, clientY: 310 });
        fireEvent.pointerMove(document, { pointerId: 2, clientY: 110 });
        expect(onPadParam).not.toHaveBeenCalled();

        fireEvent.pointerMove(document, { pointerId: 1, clientY: 160 });
        expect(onPadParam.mock.calls).toEqual([[0, 'volume', 0.75]]);
    });

    it.each([
        ['lifting', () => fireEvent.pointerUp(document, { pointerId: 2 })],
        ['being cancelled', () => fireEvent.pointerCancel(document, { pointerId: 2 })],
    ])('is not ended by another pointer %s', (_how, end) => {
        const { onPadParam, fader } = mount();
        fireEvent.pointerDown(fader, { pointerId: 1, clientY: 210 });
        onPadParam.mockClear();

        end();
        fireEvent.pointerMove(document, { pointerId: 1, clientY: 160 });

        expect(onPadParam.mock.calls).toEqual([[0, 'volume', 0.75]]);
    });

    it('ends when another fader is taken, though no release was seen', () => {
        const { onPadParam, fader } = mount();
        const other = placeFader('P1');
        fireEvent.pointerDown(fader, { clientY: 210 });
        fireEvent.pointerDown(other, { clientY: 210 });
        onPadParam.mockClear();

        fireEvent.pointerMove(document, { clientY: 160 });

        expect(onPadParam.mock.calls).toEqual([[1, 'volume', 0.75]]);
    });
});

describe('the keyboard on a Toaster mixer fader', () => {
    function mount(volume: number) {
        const onPadParam = vi.fn();
        render(<PadMixer pads={[makePad(0, { volume })]} onPadParam={onPadParam} />);
        return { onPadParam, fader: screen.getByRole('slider', { name: 'P0 volume' }) };
    }

    it('leaves the focus ring to the stylesheet, with no outline of its own besides', () => {
        const { fader } = mount(0.5);

        expect(fader).toHaveClass('toaster-fader', 'outline-none');
        expect(fader.className).not.toMatch(/outline-(?!none\b)/u);
    });

    it('lifts the cap on no layer of its own, which would cover the ring', () => {
        const { fader } = mount(0.5);

        expect(Array.from(capOf(fader).classList).filter((name) => name.startsWith('z-'))).toEqual([]);
    });

    it('keeps 4px of scroll padding beside the strips, for the ring of a control scrolled into view', () => {
        const { fader } = mount(0.5);

        expect(fader.closest('.toaster-mixer')).toHaveClass('scroll-px-1', 'overflow-x-auto');
    });

    it.each(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'])(
        'leaves %s with Cmd, Ctrl or Alt held to the app',
        (key) => {
            const { onPadParam, fader } = mount(0.5);

            const untouched = [{ metaKey: true }, { ctrlKey: true }, { altKey: true }].map((held) =>
                fireEvent.keyDown(fader, { key, ...held })
            );

            // `fireEvent` answers false when the default was prevented.
            expect(untouched).toEqual([true, true, true]);
            expect(onPadParam).not.toHaveBeenCalled();
        }
    );

    it.each([
        ['ArrowUp', 0.6],
        ['ArrowDown', 0.4],
    ])('steps by a tenth on %s with Shift held', (key, volume) => {
        const { onPadParam, fader } = mount(0.5);

        fireEvent.keyDown(fader, { key, shiftKey: true });

        expect(onPadParam.mock.calls).toEqual([[0, 'volume', volume]]);
    });
});

describe('the readings of a Toaster mixer strip', () => {
    it('reads the volume to assistive technology as a percentage', () => {
        render(<PadMixer pads={[makePad(0, { volume: 0.84 })]} onPadParam={vi.fn()} />);

        expect(screen.getByRole('slider', { name: 'P0 volume' })).toHaveAttribute('aria-valuetext', '84%');
    });

    it('rounds a volume between two percents to the nearer one', () => {
        const { container } = render(<PadMixer pads={[makePad(0, { volume: 0.846 })]} onPadParam={vi.fn()} />);

        expect(container.querySelector('[data-strip-volume]')).toHaveTextContent(/^85$/u);
        expect(screen.getByRole('slider', { name: 'P0 volume' })).toHaveAttribute('aria-valuenow', '85');
    });

    it.each([
        [-0.006, 'L1'],
        [-0.004, 'C'],
        [0.004, 'C'],
        [0.006, 'R1'],
    ])('rounds a pan near the centre: %s reads %s', (pan, reading) => {
        const { container } = render(<PadMixer pads={[makePad(0, { pan })]} onPadParam={vi.fn()} />);

        expect(container.querySelector('[data-strip-pan]')).toHaveTextContent(`Pan ${reading}`);
    });
});

describe('the chosen Toaster mixer strip name', () => {
    function classesOfNames(onSelectPad?: (padIndex: number) => void): [string[], string[]] {
        const { container } = render(
            <PadMixer
                pads={[makePad(0), makePad(1)]}
                selectedIndex={0}
                onPadParam={vi.fn()}
                onSelectPad={onSelectPad}
            />
        );
        const [chosen = [], other = []] = Array.from(container.querySelectorAll('[data-strip-name]'), (name) =>
            (name.getAttribute('class') ?? '').split(' ')
        );
        return [chosen, other];
    }

    // The mark of the chosen row in the Pattern view: a fill and a heavier weight, so not colour alone.
    it.each([
        ['as a button', vi.fn()],
        ['as plain text', undefined],
    ])('carries the chosen row mark and the other does not, %s', (_how, onSelectPad) => {
        const [chosen, other] = classesOfNames(onSelectPad);

        expect(chosen).toEqual(expect.arrayContaining(['bg-choice-fill', 'font-[450]', 'text-choice']));
        expect(other).toContain('text-text-tertiary');
        expect(other).not.toContain('bg-choice-fill');
        expect(other).not.toContain('font-[450]');
        expect(chosen.join(' ')).not.toMatch(/underline|pad-text/u);
    });

    it('keeps the same box chosen or not: 2px of fill above the text, and all its width for the text', () => {
        const [chosen, other] = classesOfNames(vi.fn());

        const box = ['-mt-0.5', 'h-[42px]', 'pt-0.5', 'w-[calc(100%-2px)]', 'rounded-micro'];
        for (const classes of [chosen, other]) {
            expect(classes).toEqual(expect.arrayContaining(box));
            expect(classes).not.toContain('px-px');
        }
    });
});

describe('a long word in a Toaster mixer strip name', () => {
    // jsdom measures no text: these are the rules the browser is given, and the picture run reads the lines.
    it('is set a little tighter, and broken only where it still does not fit', () => {
        render(<PadMixer pads={[makePad(0, { name: 'Shimmer' })]} onPadParam={vi.fn()} onSelectPad={vi.fn()} />);

        const text = screen.getByRole('button', { name: 'Shimmer' }).querySelector('span');

        expect(text).toHaveClass('tracking-[-0.32px]', 'wrap-break-word');
        expect(text).not.toHaveClass('hyphens-auto');
    });

    it("is given a width short of the strip's edge, which a longer word may widen up to the button's", () => {
        render(<PadMixer pads={[makePad(0, { name: 'Low Tom' })]} onPadParam={vi.fn()} onSelectPad={vi.fn()} />);

        const text = screen.getByRole('button', { name: 'Low Tom' }).querySelector('span');

        expect(text).toHaveClass('w-min', 'min-w-[calc(100%-6px)]', 'max-w-full');
    });

    it('offers a line break between the two words of "Woodblock", and changes no text', () => {
        render(<PadMixer pads={[makePad(0, { name: 'Woodblock' })]} onPadParam={vi.fn()} onSelectPad={vi.fn()} />);

        const name = screen.getByRole('button', { name: 'Woodblock' });

        const nodes = Array.from(name.querySelector('span')?.childNodes ?? []);
        expect(nodes.map((node) => node.textContent || node.nodeName)).toEqual(['Wood', 'WBR', 'block']);
        expect(name.textContent).toBe('Woodblock');
        expect(name).toHaveAttribute('title', 'Woodblock');
        // A browser reads a `<wbr>` in a button's content as a space ("Wood block"); jsdom does not.
        expect(name).toHaveAttribute('aria-label', 'Woodblock');
    });
});

/** What forced colours set on the `::after` of this key, a later rule over an earlier one. */
function forcedHitArea(key: Element): Map<string, string> {
    const rules = stylesheetRules().filter(
        ({ selector, conditional }) =>
            conditional.join(' ').includes('forced-colors') &&
            selector.includes('.toaster-strip-key') &&
            key.matches(selector.replaceAll('::after', ''))
    );
    return new Map(rules.flatMap((rule) => rule.declarations).map(({ property, value }) => [property, value]));
}

/** The border forced colours give a key, side by side, as the utility this key wears declares it. */
function forcedBorder(key: Element): Record<'top' | 'right' | 'bottom' | 'left', number> {
    const utility = ['daw-key', 'daw-key-on'].find((name) => key.classList.contains(name));
    if (utility === undefined) {
        throw new Error('the key wears neither daw-key nor daw-key-on');
    }

    const css = readFileSync(resolve(process.cwd(), 'src/styles/main.css'), 'utf8');
    const body = new RegExp(`@utility ${utility} \\{\\n([\\s\\S]*?)\\n\\}`, 'u').exec(css)?.[1];
    const forced = /@media \(forced-colors: active\) \{([^}]*)\}/u.exec(body ?? '')?.[1];
    const all = /(?:^|\s)border: (\d+)px /u.exec(forced ?? '')?.[1];
    if (all === undefined) {
        throw new Error(`main.css gives ${utility} no border under forced colours`);
    }
    const side = (name: string) => Number(new RegExp(`border-${name}: (\\d+)px `, 'u').exec(forced ?? '')?.[1] ?? all);
    return { top: side('top'), right: side('right'), bottom: side('bottom'), left: side('left') };
}

describe('Toaster mixer mute and solo under forced colours', () => {
    // Forced colours give a key a border, and the click area is measured from inside it. The key is 19 by
    // 18, and 2px part M from S.
    it.each([
        ['off', false],
        ['on', true],
    ])('are 24 by 24 to hit and apart from each other, %s', (_state, latched) => {
        render(<PadMixer pads={[makePad(0, { muted: latched, soloed: latched })]} onPadParam={vi.fn()} />);
        const reach = (name: string) => {
            const key = screen.getByRole('button', { name });
            const offsets = forcedHitArea(key);
            const border = forcedBorder(key);
            const out = (side: keyof typeof border) => -Number.parseInt(offsets.get(side) ?? '', 10) - border[side];
            return { left: out('left'), right: out('right'), top: out('top'), bottom: out('bottom') };
        };

        const mute = reach('Mute P0');
        const solo = reach('Solo P0');

        for (const key of [mute, solo]) {
            expect([19 + key.left + key.right, 18 + key.top + key.bottom]).toEqual([24, 24]);
        }
        expect(mute.right + solo.left).toBe(2);
    });
});
