import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { KEY_GROUP_LINE_CLASS_NAME } from '#/utils/Styles/keyGroupLine';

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

    it('draws one line round its keys and holds them at 24px inside it, with no tray', () => {
        render(
            <DawKeySlot role="group" aria-label="Theme">
                Keys
            </DawKeySlot>
        );

        const slot = screen.getByRole('group', { name: 'Theme' });
        expect(slot).toHaveClass(...KEY_GROUP_LINE_CLASS_NAME.split(' '), '*:h-6', '*:data-[size=icon-sm]:w-6');
        const tray = Array.from(slot.classList).filter((name) => /^(?:daw-|bg-|shadow)/u.test(name));
        expect(tray).toEqual([]);
    });

    it('draws nothing of its own round tabs or a list, and leaves their keys their own size', () => {
        render(
            <DawKeySlot role="group" aria-label="Tabs" outlined={false}>
                Keys
            </DawKeySlot>
        );

        const slot = screen.getByRole('group', { name: 'Tabs' });
        const painting = Array.from(slot.classList).filter((name) =>
            /^(?:daw-|bg-|p[xytrbl]?-|border|rounded|shadow|\*:)/u.test(name)
        );
        expect(painting).toEqual([]);
        expect(slot).not.toHaveAttribute('outlined');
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
