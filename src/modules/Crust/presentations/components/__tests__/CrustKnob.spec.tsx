import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { openKnobGestures } from '../../../__tests__/openKnobGestures';
import { type CrustPatch } from '../../../models/CrustPatch';
import { CrustKnob } from '../CrustKnob';

function renderKnob({ deadReason = null }: { deadReason?: string | null } = {}) {
    const setParam = vi.fn<(key: keyof CrustPatch, value: unknown, transient?: boolean) => void>();
    const gestures = openKnobGestures();
    render(
        <CrustKnob
            param="scHpfFreq"
            name="Frequency"
            value={60}
            valueText="60 Hz"
            min={20}
            max={200}
            step={1}
            defaultValue={60}
            deadReason={deadReason}
            setParam={setParam}
            gestures={gestures}
        />
    );
    const knob = screen.getByRole('slider', { name: 'Frequency' });
    Object.defineProperties(knob, {
        setPointerCapture: { configurable: true, value: vi.fn() },
        releasePointerCapture: { configurable: true, value: vi.fn() },
    });

    return { knob, setParam, gestures };
}

describe('a Crust knob', () => {
    it('says its name and value with the unit', () => {
        const { knob } = renderKnob();

        expect(knob).toHaveAttribute('aria-valuenow', '60');
        expect(knob).toHaveAttribute('aria-valuetext', '60 Hz');
    });

    it('writes a step from the keyboard', () => {
        const { knob, setParam } = renderKnob();

        fireEvent.keyDown(knob, { key: 'ArrowUp' });

        expect(setParam).toHaveBeenCalledTimes(1);
        expect(setParam.mock.calls[0]?.slice(0, 2)).toEqual(['scHpfFreq', 61]);
    });

    it('previews a drag and ends it with one write that is not a preview', () => {
        const { knob, setParam } = renderKnob();

        fireEvent.pointerDown(knob, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(knob, { pointerId: 1, clientY: 80 });
        expect(setParam).toHaveBeenLastCalledWith('scHpfFreq', expect.any(Number), true);
        fireEvent.pointerUp(knob, { pointerId: 1 });

        expect(setParam).toHaveBeenLastCalledWith('scHpfFreq', expect.any(Number), false);
        expect(setParam.mock.calls.filter((call) => call[2] === false)).toHaveLength(1);
    });

    it('abandons an unfinished drag when the window loses focus', () => {
        const { knob, setParam, gestures } = renderKnob();

        fireEvent.pointerDown(knob, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(knob, { pointerId: 1, clientY: 80 });
        fireEvent.blur(window);

        expect(gestures.cancel).toHaveBeenCalledExactlyOnceWith('scHpfFreq');
        expect(setParam.mock.calls.filter((call) => call[2] === false)).toHaveLength(0);
    });

    it('stays focusable while dead, says why and writes nothing', () => {
        const { knob, setParam } = renderKnob({ deadReason: 'Turn High-pass on first' });

        expect(knob).toHaveAttribute('aria-disabled', 'true');
        expect(knob).toHaveAttribute('aria-valuetext', '60 Hz');
        expect(knob).toHaveAccessibleDescription('Turn High-pass on first');
        knob.focus();
        expect(knob).toHaveFocus();

        fireEvent.keyDown(knob, { key: 'ArrowUp' });
        fireEvent.doubleClick(knob);
        fireEvent.pointerDown(knob, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(knob, { pointerId: 1, clientY: 80 });
        fireEvent.pointerUp(knob, { pointerId: 1 });

        expect(setParam).not.toHaveBeenCalled();
    });
});
