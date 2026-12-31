import { type ReactElement, StrictMode, useState } from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { DawContextMenuSurface } from '../DawContextMenuSurface';

const MenuBesideControl = (): ReactElement => {
    const [menuOpen, setMenuOpen] = useState(false);

    return (
        <>
            <button onClick={() => setMenuOpen(true)} type="button">
                Open menu
            </button>
            <button type="button">Elsewhere</button>
            {menuOpen ? (
                <DawContextMenuSurface onClose={() => setMenuOpen(false)} x={10} y={20}>
                    <button role="menuitem" type="button">
                        Item
                    </button>
                </DawContextMenuSurface>
            ) : null}
        </>
    );
};

/** A menu its owner closes: it asks for no close of its own when the focus leaves it. */
const MenuHeldOpen = ({ open }: { open: boolean }): ReactElement => (
    <>
        <button type="button">Open menu</button>
        {open ? (
            <DawContextMenuSurface x={10} y={20}>
                <button role="menuitem" type="button">
                    Item
                </button>
            </DawContextMenuSurface>
        ) : null}
    </>
);

const openMenu = (): HTMLElement => {
    const opener = screen.getByRole('button', { name: 'Open menu' });
    opener.focus();
    fireEvent.click(opener);
    expect(screen.getByRole('menuitem', { name: 'Item' })).toHaveFocus();
    return opener;
};

describe('DawContextMenuSurface focus return', () => {
    it('leaves the focus with a control that took it and so closed the menu', () => {
        render(<MenuBesideControl />);
        openMenu();

        act(() => screen.getByRole('button', { name: 'Elsewhere' }).focus());

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Elsewhere' })).toHaveFocus();
    });

    it('returns the focus when the menu closes with the focus on nothing', () => {
        render(<MenuBesideControl />);
        const opener = openMenu();

        act(() => screen.getByRole('menuitem', { name: 'Item' }).blur());

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(opener).toHaveFocus();
    });

    // Strict Mode runs the cleanup once with the menu still on the page and the focus in it.
    it('still returns the focus after Strict Mode has run the effects twice over the open menu', () => {
        const view = render(<MenuHeldOpen open={false} />, { wrapper: StrictMode });
        const opener = screen.getByRole('button', { name: 'Open menu' });
        opener.focus();

        view.rerender(<MenuHeldOpen open />);
        expect(screen.getByRole('menuitem', { name: 'Item' })).toHaveFocus();
        view.rerender(<MenuHeldOpen open={false} />);

        expect(opener).toHaveFocus();
    });
});
