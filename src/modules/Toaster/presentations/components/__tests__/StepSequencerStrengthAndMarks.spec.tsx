import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { getChoice, openCardByKeyboard, renderStepGrid } from '../../../__tests__/renderStepGrid';
import { type StepCondition } from '../../../models/ToasterKit';

describe('StepSequencer strength by keyboard', () => {
    it.each([
        { key: 'ArrowUp', from: 0.8, to: 0.85 },
        { key: 'ArrowDown', from: 0.8, to: 0.75 },
        { key: 'ArrowUp', from: 0.98, to: 1 },
        { key: 'ArrowDown', from: 0.07, to: 0.05 },
    ])('sets $to with Alt and $key from $from', ({ key, from, to }) => {
        const { cell, writes } = renderStepGrid({ step: { active: true, velocity: from } });

        const notPrevented = fireEvent.keyDown(cell, { key, altKey: true });

        expect(writes.onSetVelocity.mock.calls).toEqual([[0, 4, to]]);
        expect(notPrevented).toBe(false);
        expect(writes.onToggleStep).not.toHaveBeenCalled();
    });

    it.each([
        { key: 'ArrowUp', velocity: 1 },
        { key: 'ArrowDown', velocity: 0.05 },
    ])('writes nothing with Alt and $key at the limit $velocity', ({ key, velocity }) => {
        const { cell, writes } = renderStepGrid({ step: { active: true, velocity } });

        const notPrevented = fireEvent.keyDown(cell, { key, altKey: true });

        expect(writes.onSetVelocity).not.toHaveBeenCalled();
        expect(notPrevented).toBe(false);
    });

    it('does nothing on a step that is off', () => {
        const { cell, writes } = renderStepGrid({ step: { active: false } });

        fireEvent.keyDown(cell, { key: 'ArrowUp', altKey: true });

        expect(writes.onSetVelocity).not.toHaveBeenCalled();
        expect(writes.onToggleStep).not.toHaveBeenCalled();
    });

    it('leaves the arrow keys without Alt alone', () => {
        const { cell, writes } = renderStepGrid({ step: { active: true } });

        const notPrevented = fireEvent.keyDown(cell, { key: 'ArrowUp' });

        expect(writes.onSetVelocity).not.toHaveBeenCalled();
        expect(notPrevented).toBe(true);
    });

    it.each([{ metaKey: true }, { ctrlKey: true }])('leaves Alt+Up with %o to the app', (modifier) => {
        const { cell, writes } = renderStepGrid({ step: { active: true } });

        const notPrevented = fireEvent.keyDown(cell, { key: 'ArrowUp', altKey: true, ...modifier });

        expect(writes.onSetVelocity).not.toHaveBeenCalled();
        expect(notPrevented).toBe(true);
    });

    it('says so in the title of a step', () => {
        const { cell } = renderStepGrid();

        expect(cell.getAttribute('title')).toContain('Alt+Up/Down');
    });
});

describe('StepSequencer condition mark', () => {
    const SHORT: { condition: StepCondition; short: string }[] = [
        { condition: 'fill', short: 'F' },
        { condition: 'not-fill', short: '!F' },
        { condition: 'first', short: '1' },
        { condition: 'not-first', short: '!1' },
    ];

    it.each(SHORT)('shortens $condition to $short beside a repeat mark', ({ condition, short }) => {
        const { cell } = renderStepGrid({ step: { active: true, retriggerCount: 1, condition } });

        expect(screen.getByTestId('toaster-step-condition-0-4').textContent).toBe(short);
        expect(cell).toHaveAccessibleName(new RegExp(`condition ${condition}`, 'u'));
    });

    it.each([
        { condition: 'fill', mark: 'fill' },
        { condition: 'not-fill', mark: '!fill' },
        { condition: 'first', mark: 'first' },
        { condition: 'not-first', mark: '!first' },
    ] as const)('marks $condition alone on a step as $mark', ({ condition, mark }) => {
        renderStepGrid({ step: { active: true, condition } });

        expect(screen.getByTestId('toaster-step-condition-0-4').textContent).toBe(mark);
    });

    it.each(SHORT)('shortens $condition to $short when the pattern is over sixteen steps', ({ condition, short }) => {
        renderStepGrid({ step: { active: true, condition }, bars: 2 });

        expect(screen.getByTestId('toaster-step-condition-0-4').textContent).toBe(short);
    });
});

describe('StepSequencer sound lock mark', () => {
    it.each([
        { soundLock: 'modal-tabla', mark: 'tabla' },
        { soundLock: 'modal-bongo', mark: 'bongo' },
        { soundLock: 'modal-woodblock', mark: 'woodblock' },
        { soundLock: 'modal-metal', mark: 'metal' },
    ] as const)('marks a step locked to $soundLock as $mark', ({ soundLock, mark }) => {
        renderStepGrid({ step: { active: true, soundLock } });

        expect(screen.getByTestId('toaster-step-soundlock-0-4').textContent).toBe(mark);
    });
});

describe('StepSequencer strength by Alt-drag', () => {
    it.each([
        { way: 'far up', clientY: -500, velocity: 1 },
        { way: 'far down', clientY: 500, velocity: 0.05 },
    ])('stops at $velocity when dragged $way', ({ clientY, velocity }) => {
        const { cell, writes } = renderStepGrid({ step: { active: true } });
        // jsdom has no pointer capture.
        cell.setPointerCapture = () => undefined;

        fireEvent.pointerDown(cell, { button: 0, altKey: true, clientY: 0 });
        fireEvent.pointerMove(cell, { clientY });

        expect(writes.onSetVelocity.mock.calls).toEqual([[0, 4, velocity]]);
    });
});

describe('StepSequencer held keys', () => {
    it.each(['Enter', ' '])('ignores the repeats of "%s" held on a step', (key) => {
        const { cell, writes } = renderStepGrid();

        fireEvent.keyDown(cell, { key });
        const notPrevented = fireEvent.keyDown(cell, { key, repeat: true });

        expect(writes.onToggleStep).toHaveBeenCalledTimes(1);
        expect(notPrevented).toBe(false);
    });
});

describe('StepSequencer condition beside a repeat mark on a narrow step', () => {
    const conditionLine = () => screen.getByTestId('toaster-step-condition-0-4').classList;
    const both = { active: true, retriggerCount: 1, condition: 'not-first' } as const;

    it.each([
        { pattern: 'two bars of sixteen', shown: { bars: 2 } },
        { pattern: 'one bar of thirty-two', shown: { stepsPerBar: 32 } },
    ])('takes the lower line in $pattern', ({ shown }) => {
        renderStepGrid({ step: both, ...shown });

        expect(screen.getByTestId('toaster-step-condition-0-4').textContent).toBe('!1');
        expect(conditionLine().contains('bottom-0.5')).toBe(true);
        expect(conditionLine().contains('top-0.5')).toBe(false);
    });

    it.each([
        { why: 'the step has its own sound there', step: { ...both, soundLock: 'clave' }, bars: 2 },
        { why: 'the steps are not narrow', step: both, bars: 1 },
        { why: 'there is no repeat mark', step: { ...both, retriggerCount: 0 }, bars: 2 },
    ] as const)('stays on the upper line when $why', ({ step, bars }) => {
        renderStepGrid({ step, bars });

        expect(conditionLine().contains('top-0.5')).toBe(true);
        expect(conditionLine().contains('bottom-0.5')).toBe(false);
    });
});

describe('StepSequencer values a hair off full chance or the beat', () => {
    it('draws no chance dot and names no probability for a chance a hair under 100%', () => {
        const { cell } = renderStepGrid({ step: { active: true, probability: 0.9999999999999999 } });

        expect(cell.querySelector('[data-step-probability]')).toBeNull();
        expect(cell.getAttribute('aria-label')).not.toContain('probability');
    });

    it('names no nudge for a timing a hair off the beat', () => {
        const { cell } = renderStepGrid({ step: { active: true, microTiming: -1.3877787807814457e-17 } });

        expect(cell.getAttribute('aria-label')).not.toContain('nudge');
    });

    it('draws the dot and names a chance just outside the tolerance', () => {
        const { cell } = renderStepGrid({ step: { active: true, probability: 0.999998 } });

        expect(cell.querySelector('[data-step-probability]')).not.toBeNull();
        expect(cell.getAttribute('aria-label')).toContain('probability 100%');
    });

    it('keeps the lower condition and the chance dot together on a narrow step', () => {
        const { cell } = renderStepGrid({
            step: { active: true, retriggerCount: 1, condition: 'not-first', probability: 0.5 },
            bars: 2,
        });
        const condition = screen.getByTestId('toaster-step-condition-0-4').classList;

        expect(condition.contains('bottom-0.5')).toBe(true);
        expect(condition.contains('mr-1')).toBe(false);
        expect(cell.querySelectorAll('[data-step-probability]')).toHaveLength(1);
    });
});

describe('StepSequencer marks', () => {
    const marksOf = (cell: HTMLElement) => Array.from(cell.children);

    it('draws nothing inside a plain hit', () => {
        const { cell } = renderStepGrid({ step: { active: true } });

        expect(marksOf(cell)).toEqual([]);
    });

    it.each([
        { mark: 'repeat', step: { retriggerCount: 2 }, text: '3×' },
        { mark: 'chance dot', step: { probability: 0.5 }, text: '' },
        { mark: 'condition', step: { condition: 'fill' }, text: 'fill' },
        { mark: 'sound lock', step: { soundLock: 'clave' }, text: 'clave' },
    ] as const)('draws one element for a $mark', ({ step, text }) => {
        const { cell } = renderStepGrid({ step: { active: true, ...step } });

        expect(marksOf(cell).map((mark) => mark.textContent)).toEqual([text]);
    });

    it('draws one element for each of all four', () => {
        const { cell } = renderStepGrid({
            step: { active: true, retriggerCount: 1, probability: 0.5, condition: 'first', soundLock: 'clave' },
        });

        expect(marksOf(cell)).toHaveLength(4);
        expect(cell.querySelectorAll('[data-step-probability]')).toHaveLength(1);
    });

    it('draws no mark for the condition "always"', () => {
        renderStepGrid({ step: { active: true, condition: 'always' } });

        expect(screen.queryByTestId('toaster-step-condition-0-4')).toBeNull();
    });

    it('says Alt-drag in the title of a step', () => {
        const { cell } = renderStepGrid();

        expect(cell.getAttribute('title')).toContain('Alt-drag');
    });
});

describe('StepSequencer with a second row', () => {
    it('writes to the row that was used', () => {
        const { writes } = renderStepGrid({ pads: 2 });
        const second = screen.getByTestId('toaster-step-1-4');

        fireEvent.pointerDown(second, { button: 0 });
        openCardByKeyboard(second);
        fireEvent.click(getChoice('Repeat', '2×'));

        expect(writes.onToggleStep.mock.calls).toEqual([[1, 4]]);
        expect(writes.onSetRetrigger.mock.calls).toEqual([[1, 4, 1]]);
    });
});
