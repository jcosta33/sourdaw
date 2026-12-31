import { createEvent, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { type CrustHandleStep } from '../../helpers/crustHitMoves';
import { CrustHitHandle } from '../CrustHitHandle';

function renderHandle() {
    const onStep = vi.fn<(step: CrustHandleStep) => void>();
    render(
        <svg>
            <CrustHitHandle
                name="Frequency of the hit"
                hint="Drag to try the hit at another frequency"
                slider={{ range: [20, 20_000], now: 200, text: '200 Hz' }}
                point={{ x: 10, y: 20 }}
                onStep={onStep}
            />
        </svg>
    );

    return { onStep, handle: screen.getByRole('slider', { name: 'Frequency of the hit' }) };
}

describe('Crust hit handle', () => {
    it('is a focusable slider that says where it stands', () => {
        const { handle } = renderHandle();

        handle.focus();

        expect(handle).toHaveFocus();
        expect(handle).toHaveAttribute('aria-valuemin', '20');
        expect(handle).toHaveAttribute('aria-valuemax', '20000');
        expect(handle).toHaveAttribute('aria-valuenow', '200');
        expect(handle).toHaveAttribute('aria-valuetext', '200 Hz');
        expect(handle.querySelector('title')?.textContent).toBe('Drag to try the hit at another frequency');
    });

    it.each<[string, CrustHandleStep]>([
        ['ArrowLeft', 'back'],
        ['ArrowDown', 'back'],
        ['ArrowRight', 'forward'],
        ['ArrowUp', 'forward'],
        ['PageDown', 'far-back'],
        ['PageUp', 'far-forward'],
        ['Home', 'start'],
        ['End', 'end'],
    ])('claims %s and steps %s', (key, step) => {
        const { handle, onStep } = renderHandle();
        const press = createEvent.keyDown(handle, { key });

        fireEvent(handle, press);

        expect(press.defaultPrevented).toBe(true);
        expect(onStep).toHaveBeenCalledExactlyOnceWith(step);
    });

    it.each([
        { key: 'Tab' },
        { key: 'Delete' },
        { key: 'ArrowLeft', metaKey: true },
        { key: 'ArrowLeft', ctrlKey: true },
        { key: 'ArrowLeft', altKey: true },
    ])('leaves $key to whoever else wants it', (init) => {
        const { handle, onStep } = renderHandle();
        const press = createEvent.keyDown(handle, init);

        fireEvent(handle, press);

        expect(press.defaultPrevented).toBe(false);
        expect(onStep).not.toHaveBeenCalled();
    });
});
