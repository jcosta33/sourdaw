import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { openKnobGestures } from '../../../__tests__/openKnobGestures';
import { type CrustPatch, DEFAULT_CRUST_PATCH } from '../../../models/CrustPatch';
import { CrustFaderRow } from '../CrustFaderRow';

function renderRow(patch: Partial<CrustPatch> = {}) {
    const setParam = vi.fn();
    const onResetPeak = vi.fn();
    const gestures = openKnobGestures();
    const ceilingEntry = { start: vi.fn(), preview: vi.fn(), settle: vi.fn(), cancel: vi.fn() };
    render(
        <CrustFaderRow
            patch={{ ...DEFAULT_CRUST_PATCH, ...patch }}
            setParam={setParam}
            gestures={gestures}
            ceilingEntry={ceilingEntry}
            onResetPeak={onResetPeak}
        />
    );
    return { setParam, onResetPeak, gestures, ceilingEntry };
}

const push = (): HTMLElement => screen.getByRole('slider', { name: 'Push, input gain' });
const ceilingField = (): HTMLElement => screen.getByRole('spinbutton', { name: 'Output ceiling in dBTP' });

/** jsdom has no pointer capture, which the slider asks of its thumb. */
function allowCapture(thumb: HTMLElement): void {
    Object.defineProperties(thumb, {
        setPointerCapture: { configurable: true, value: vi.fn() },
        releasePointerCapture: { configurable: true, value: vi.fn() },
        hasPointerCapture: { configurable: true, value: () => true },
    });
    const slider = thumb.closest('[data-slot="slider"]');
    if (!slider) {
        throw new Error('The fader has no slider');
    }
    vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 180, 28));
}

/**
 * The slider and the box around it, 180px long. A press off the cap takes the pointer for that box, so the drag
 * that follows is read there.
 */
function boxesOf(thumb: HTMLElement): { slider: Element; fader: HTMLElement } {
    const slider = thumb.closest('[data-slot="slider"]');
    const fader = slider?.parentElement;
    if (!slider || !fader) {
        throw new Error('The fader has no boxes');
    }
    Object.defineProperty(fader, 'setPointerCapture', { configurable: true, value: vi.fn() });
    // The slider asks these of whatever it is pressed on, when the press is left to it.
    Object.defineProperties(slider, {
        setPointerCapture: { configurable: true, value: vi.fn() },
        releasePointerCapture: { configurable: true, value: vi.fn() },
        hasPointerCapture: { configurable: true, value: () => false },
    });
    vi.spyOn(fader, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 180, 28));
    vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 180, 28));
    return { slider, fader };
}

describe('CrustFaderRow', () => {
    it('names both faders and reads each level with its unit', () => {
        renderRow({ gain: 6 });

        expect(push()).toHaveAttribute('aria-valuenow', '6');
        expect(push()).toHaveAttribute('aria-valuetext', '+6.0 dB');
        expect(screen.getByText('+6.0 dB')).toBeVisible();
        const ceiling = screen.getByRole('slider', { name: 'Ceiling, output level' });
        expect(ceiling).toHaveAttribute('aria-valuetext', '−0.3 dBTP');
        expect(ceilingField()).toHaveValue('−0.3');
        // The typed field alone carries its name, so the two controls can be told apart.
        expect(screen.getAllByLabelText('Output ceiling in dBTP')).toEqual([ceilingField()]);
    });

    it.each([
        ['Push, input gain', 'gain', 6.1],
        ['Ceiling, output level', 'ceiling', -0.2],
    ])('previews and then writes %s once for an arrow key', (name, param, next) => {
        const { setParam } = renderRow({ gain: 6 });

        fireEvent.keyDown(screen.getByRole('slider', { name }), { key: 'ArrowRight' });

        expect(setParam.mock.calls).toEqual([
            [param, next, true],
            [param, next, false],
        ]);
    });

    it('previews a drag and writes it once on release', () => {
        const { setParam } = renderRow();
        allowCapture(push());

        fireEvent.pointerDown(push(), { button: 0, pointerId: 1, clientX: 0 });
        fireEvent.pointerMove(push(), { pointerId: 1, clientX: 30 });
        fireEvent.pointerUp(push(), { pointerId: 1, clientX: 30 });
        fireEvent.lostPointerCapture(push(), { pointerId: 1 });

        expect(setParam.mock.calls).toEqual([
            ['gain', 3, true],
            ['gain', 3, false],
        ]);
    });

    it.each([
        // 41px of the cap's 164px travel is 4.5 of Push's 18 dB, and 82px is 3 of the ceiling's 6 dB.
        ['Push, input gain', 'gain', 170, 129, 1.5],
        ['Ceiling, output level', 'ceiling', 10, -72, -3.3],
    ])('leaves %s alone for a press off the cap, and drags it from where it was', (name, param, from, to, level) => {
        const { setParam } = renderRow({ gain: 6 });
        const { slider, fader } = boxesOf(screen.getByRole('slider', { name }));

        fireEvent.pointerDown(slider, { button: 0, pointerId: 1, clientX: from });
        fireEvent.pointerUp(fader, { pointerId: 1, clientX: from });
        expect(setParam).not.toHaveBeenCalled();

        fireEvent.pointerDown(slider, { button: 0, pointerId: 2, clientX: from });
        fireEvent.pointerMove(fader, { pointerId: 2, clientX: to });
        fireEvent.pointerUp(fader, { pointerId: 2, clientX: to });

        expect(setParam.mock.calls).toEqual([
            [param, level, true],
            [param, level, false],
        ]);
    });

    it('moves a tenth as far for a Ctrl drag', () => {
        const { setParam } = renderRow();
        const { fader } = boxesOf(push());

        fireEvent.pointerDown(push(), { button: 0, pointerId: 1, clientX: 0, ctrlKey: true });
        fireEvent.pointerMove(fader, { pointerId: 1, clientX: 164 });
        fireEvent.pointerUp(fader, { pointerId: 1, clientX: 164 });

        // 164px is the whole travel of the cap in a 180px fader, 18 dB plainly.
        expect(setParam.mock.calls).toEqual([
            ['gain', 1.8, true],
            ['gain', 1.8, false],
        ]);
    });

    it('writes nothing for a drag the window loses, and cancels it', () => {
        const { setParam, gestures } = renderRow();
        allowCapture(push());

        fireEvent.pointerDown(push(), { button: 0, pointerId: 1, clientX: 0 });
        fireEvent.pointerMove(push(), { pointerId: 1, clientX: 30 });
        fireEvent.blur(window);
        fireEvent.pointerUp(push(), { pointerId: 1, clientX: 30 });

        expect(gestures.cancel).toHaveBeenCalledExactlyOnceWith('gain');
        expect(setParam.mock.calls).toEqual([['gain', 3, true]]);
    });

    it('shows whether True peak is on and switches it', () => {
        const { setParam } = renderRow({ truePeak: true });
        const key = screen.getByRole('button', { name: 'True peak' });
        expect(key).toHaveAttribute('aria-pressed', 'true');

        fireEvent.click(key);

        expect(setParam).toHaveBeenCalledExactlyOnceWith('truePeak', false);
    });

    it('asks for the peak reset without writing the patch', () => {
        const { setParam, onResetPeak } = renderRow();

        fireEvent.click(screen.getByRole('button', { name: 'Reset peak' }));

        expect(onResetPeak).toHaveBeenCalledTimes(1);
        expect(setParam).not.toHaveBeenCalled();
    });

    it('previews a typed ceiling and settles it when the field is left', () => {
        const { ceilingEntry } = renderRow();

        fireEvent.focus(ceilingField());
        fireEvent.change(ceilingField(), { target: { value: '-1.5' } });
        expect(ceilingEntry.preview).toHaveBeenCalledExactlyOnceWith(-1.5);
        expect(ceilingEntry.settle).not.toHaveBeenCalled();
        fireEvent.blur(ceilingField());

        expect(ceilingEntry.settle).toHaveBeenCalledTimes(1);
        expect(ceilingEntry.cancel).not.toHaveBeenCalled();
    });

    it('cancels a typed ceiling on Escape', () => {
        const { ceilingEntry } = renderRow();

        fireEvent.focus(ceilingField());
        fireEvent.change(ceilingField(), { target: { value: '-4' } });
        fireEvent.keyDown(ceilingField(), { key: 'Escape' });

        expect(ceilingEntry.cancel).toHaveBeenCalledTimes(1);
        expect(ceilingEntry.settle).not.toHaveBeenCalled();
        expect(ceilingField()).toHaveValue('−0.3');
    });

    it.each(['-1.5', '−1.5', '−1,5'])('takes %s typed as minus one and a half', (text) => {
        const { ceilingEntry } = renderRow();

        fireEvent.focus(ceilingField());
        fireEvent.change(ceilingField(), { target: { value: text } });

        expect(ceilingEntry.preview).toHaveBeenCalledExactlyOnceWith(-1.5);
    });

    it.each([
        ['ArrowUp', -0.2, '−0.2'],
        ['ArrowDown', -0.4, '−0.4'],
    ])('steps the typed ceiling by a tenth for %s, and settles it on Enter', (key, level, text) => {
        const { ceilingEntry } = renderRow();
        fireEvent.focus(ceilingField());

        fireEvent.keyDown(ceilingField(), { key });

        expect(ceilingEntry.preview).toHaveBeenCalledExactlyOnceWith(level);
        expect(ceilingField()).toHaveValue(text);
        fireEvent.keyDown(ceilingField(), { key: 'Enter' });
        expect(ceilingEntry.settle).toHaveBeenCalledTimes(1);
    });

    it('cancels a ceiling field left empty', () => {
        const { ceilingEntry } = renderRow();

        fireEvent.focus(ceilingField());
        fireEvent.change(ceilingField(), { target: { value: '' } });
        fireEvent.blur(ceilingField());

        expect(ceilingEntry.cancel).toHaveBeenCalledTimes(1);
        expect(ceilingEntry.settle).not.toHaveBeenCalled();
    });
});
