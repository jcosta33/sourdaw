import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { CrustHitHandle } from '../CrustHitHandle';
import { CrustScreen } from '../CrustScreen';

function renderScreen() {
    const onDrag = vi.fn();
    render(
        <CrustScreen label="The hit" role="group" fallback={{ width: 300, height: 148 }} onDrag={onDrag}>
            {({ width }) => (
                <CrustHitHandle
                    name="Place of the hit"
                    hint="Drag"
                    slider={{ range: [0, width], now: 0, text: 'here' }}
                    point={{ x: 0, y: 0 }}
                    onStep={vi.fn()}
                />
            )}
        </CrustScreen>
    );
    const picture = screen.getByRole('group', { name: 'The hit' });
    vi.spyOn(picture, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 10, 300, 148));

    return { onDrag, picture, handle: screen.getByRole('slider', { name: 'Place of the hit' }) };
}

describe('Crust screen', () => {
    it('draws at the size it was laid out for until it is measured', () => {
        const { picture, handle } = renderScreen();

        expect(picture).toHaveAttribute('viewBox', '0 0 300 148');
        expect(handle).toHaveAttribute('aria-valuemax', '300');
    });

    it('follows a drag from the press until the release, and gives the handle the keyboard', () => {
        const { onDrag, picture, handle } = renderScreen();

        fireEvent.pointerDown(picture, { pointerId: 1, button: 0, clientX: 80, clientY: 40 });

        expect(handle).toHaveFocus();
        expect(onDrag).toHaveBeenLastCalledWith({ x: 60, y: 30 }, { width: 300, height: 148 });

        fireEvent.pointerMove(picture, { pointerId: 1, clientX: 120, clientY: 50 });

        expect(onDrag).toHaveBeenLastCalledWith({ x: 100, y: 40 }, { width: 300, height: 148 });
    });

    it('ignores a pointer that only passes over it, and any button but the first', () => {
        const { onDrag, picture } = renderScreen();

        fireEvent.pointerMove(picture, { pointerId: 1, clientX: 80, clientY: 40 });
        fireEvent.pointerDown(picture, { pointerId: 1, button: 2, clientX: 80, clientY: 40 });

        expect(onDrag).not.toHaveBeenCalled();
    });
});
