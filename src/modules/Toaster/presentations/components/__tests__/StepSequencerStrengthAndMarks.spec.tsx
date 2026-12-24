import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { renderStepGrid } from '../../../__tests__/renderStepGrid';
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
