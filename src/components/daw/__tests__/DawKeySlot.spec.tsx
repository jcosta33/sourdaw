import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { DawKeySlot } from '../DawKeySlot';

describe('DawKeySlot', () => {
    it('adds no role of its own and passes the one it is given through', () => {
        const { container } = render(<DawKeySlot>Keys</DawKeySlot>);
        expect(container.firstChild).not.toHaveAttribute('role');

        render(
            <DawKeySlot role="group" aria-label="Theme">
                Keys
            </DawKeySlot>
        );
        expect(screen.getByRole('group', { name: 'Theme' })).toBeInTheDocument();
    });

    it('draws no tray round its keys: no surface, padding, border or corner of its own', () => {
        render(
            <DawKeySlot role="group" aria-label="Theme">
                Keys
            </DawKeySlot>
        );

        const painting = Array.from(screen.getByRole('group', { name: 'Theme' }).classList).filter((name) =>
            /^(?:daw-|bg-|p[xytrbl]?-|border|rounded|shadow)/u.test(name)
        );
        expect(painting).toEqual([]);
    });

    it('lets a fitted slot wrap its keys with the same gap between lines, and no other', () => {
        render(
            <>
                <DawKeySlot role="group" aria-label="Fitted">
                    Keys
                </DawKeySlot>
                <DawKeySlot role="group" aria-label="Full" fullWidth>
                    Keys
                </DawKeySlot>
            </>
        );

        expect(screen.getByRole('group', { name: 'Fitted' })).toHaveClass('inline-flex', 'flex-wrap', 'gap-0.5');
        expect(screen.getByRole('group', { name: 'Full' })).not.toHaveClass('flex-wrap');
    });

    it('makes a fitted slot only as wide as its keys, up to the room it has', () => {
        render(
            <>
                <DawKeySlot role="group" aria-label="Fitted">
                    Keys
                </DawKeySlot>
                <DawKeySlot role="group" aria-label="Full" fullWidth>
                    Keys
                </DawKeySlot>
            </>
        );

        expect(screen.getByRole('group', { name: 'Fitted' })).toHaveClass('w-fit', 'max-w-full');
        expect(screen.getByRole('group', { name: 'Full' })).not.toHaveClass('w-fit');
        expect(screen.getByRole('group', { name: 'Full' })).not.toHaveClass('max-w-full');
    });

    it('gives its keys equal columns at full width without handing fullWidth to the DOM', () => {
        render(
            <DawKeySlot role="group" aria-label="Wide" fullWidth>
                Keys
            </DawKeySlot>
        );

        const slot = screen.getByRole('group', { name: 'Wide' });
        expect(slot).toHaveClass('grid', 'w-full', 'auto-cols-fr', 'grid-flow-col');
        expect(slot).not.toHaveAttribute('fullwidth');
    });

    it('does not accept styling', () => {
        const styled = { className: 'p-4' };
        render(
            <>
                {/* @ts-expect-error className is not a styling door on this component */}
                <DawKeySlot className="p-4">a</DawKeySlot>
                {/* @ts-expect-error style is not a styling door on this component */}
                <DawKeySlot style={{ padding: 4 }}>b</DawKeySlot>
                {/* @ts-expect-error a spread cannot carry styling in either */}
                <DawKeySlot {...styled}>c</DawKeySlot>
            </>
        );

        expect(screen.getByText('b')).toBeInTheDocument();
    });
});
