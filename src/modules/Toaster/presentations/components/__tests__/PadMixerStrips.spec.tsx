import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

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
